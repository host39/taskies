import { z } from "zod";

const KEY = "taskies.email-devices";
const deviceSchema = z.object({ device: z.string().min(1), expiresAt: z.string() });
const devicesSchema = z.record(z.string(), deviceSchema);

function identity(server: string, address: string): string {
  return `${server.trim().replace(/\/+$/, "")} ${address.trim().toLowerCase()}`;
}

function devices() {
  try {
    const stored = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "{}");
    const parsed = devicesSchema.safeParse(stored).data ?? {};
    return Object.fromEntries(
      Object.entries(parsed).filter(([, token]) => Date.parse(token.expiresAt) > Date.now())
    );
  } catch {
    return {};
  }
}

export function mailDevice(server: string, address: string): string | undefined {
  return devices()[identity(server, address)]?.device;
}

export function keepMailDevice(
  server: string,
  address: string,
  token: z.infer<typeof deviceSchema>
) {
  try {
    globalThis.localStorage?.setItem(
      KEY,
      JSON.stringify({ ...devices(), [identity(server, address)]: token })
    );
  } catch {
    // A known device is optional when storage is disabled.
  }
}
