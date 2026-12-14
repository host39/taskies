import { PrefGroup, PrefSwitch } from "@web/components/Settings/Pref";
import { historyOn, setHistory } from "@web/views/searches";
import { useState } from "react";
import { LuHistory } from "react-icons/lu";

/** Settings, "General": whether recent searches are kept on this device. */
export function SearchSettings() {
  const [on, setOn] = useState(historyOn);
  return (
    <PrefGroup title="Search">
      <PrefSwitch
        icon={<LuHistory aria-hidden size={24} />}
        title="Search History"
        summary={on ? "Recent searches are kept on this device" : "Nothing is kept"}
        checked={on}
        onChange={(next) => {
          setHistory(next);
          setOn(next);
        }}
      />
    </PrefGroup>
  );
}
