import { describe, expect, test } from "@rstest/core";
import { Providers } from "@web/assistant/providers";
import { MemoryStore } from "@web/store/memory";

const none = { getItem: () => null };
const local = {
  id: "local",
  kind: "compatible",
  name: "Local",
  model: "test",
  baseUrl: "http://localhost:11434/v1/",
};
const hosted = { id: "hosted", kind: "openai", name: "Hosted", model: "test" };
const file = (providers: unknown[], defaultProvider?: string) =>
  JSON.stringify({ version: 1, providers, defaultProvider });

function localFixture() {
  const store = new MemoryStore();
  return { store, providers: new Providers(store, none) };
}

describe("provider configuration files", () => {
  test("persists a selected provider privately, with no workspace records", async () => {
    const { providers, store } = localFixture();
    expect(providers.ready()).toBe(false);
    let changes = 0;
    const unsubscribe = providers.subscribe(() => {
      changes++;
    });
    await providers.importFile(file([local, { ...hosted, apiKey: "fixture-secret" }], "hosted"));
    expect(changes).toBe(1);
    expect(providers.selected()).toEqual({ ...hosted, baseUrl: "https://api.openai.com/v1" });
    expect(await store.load()).toEqual(await new MemoryStore().load());
    const reloaded = new Providers(store, none);
    await reloaded.load();
    expect(reloaded.selected()).toEqual(providers.selected());
    unsubscribe();
    await providers.importFile(file([]));
    await reloaded.load();
    expect(reloaded.ready()).toBe(false);
    expect(changes).toBe(1);
  });

  test("rejects invalid configuration without changing the previous file", async () => {
    const { providers, store } = localFixture();
    await providers.importFile(file([local]));
    const before = await store.loadDevice();
    await expect(providers.importFile("{} broken")).rejects.toThrow("valid JSON");
    await expect(providers.importFile(file([local, hosted]))).rejects.toThrow("defaultProvider");
    await expect(providers.importFile(file([local, local], "local"))).rejects.toThrow(
      "different id"
    );
    await expect(providers.importFile(file([hosted]))).rejects.toThrow("API key");
    await expect(
      providers.importFile(
        file([{ ...hosted, apiKey: "test", baseUrl: "http://remote.example/v1" }])
      )
    ).rejects.toThrow("HTTPS");
    await expect(
      providers.importFile(file([{ ...local, baseUrl: "https://user:secret@remote.example/v1" }]))
    ).rejects.toThrow("without credentials");
    await expect(
      providers.importFile(file([{ ...local, kind: "secret-incorrect-kind" }]))
    ).rejects.toThrow("Provider 1: check the kind field.");
    expect(await store.loadDevice()).toEqual(before);
    expect(providers.selected()?.id).toBe("local");
  });

  test("legacy API keys are inactive by default and can only be reused at their original endpoint", async () => {
    const store = new MemoryStore();
    const legacy = { ...hosted, id: "legacy-id" };
    await store.write({}, { secrets: { put: [{ id: "ai:legacy-id", secret: "legacy-key" }] } });
    const providers = new Providers(store, {
      getItem: () => JSON.stringify({ providers: [legacy] }),
    });
    await providers.load();
    expect(providers.ready()).toBe(false);
    await expect(
      providers.importFile(
        file([{ ...hosted, baseUrl: "https://other.example/v1", useSavedKey: true }])
      )
    ).rejects.toThrow("No unambiguous saved key");
    await providers.importFile(file([{ ...hosted, useSavedKey: true }]));
    expect(providers.ready()).toBe(true);
    const saved = (await store.loadDevice()).secrets;
    expect(saved).toContainEqual({ id: "ai:legacy-id", secret: "legacy-key" });
    expect(saved.find((s) => s.id === "ai:config:v1")?.secret).toContain("legacy-key");
    expect(JSON.stringify(providers.selected())).not.toContain("legacy-key");
  });
});
