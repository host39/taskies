import type { ListRole } from "@web/sync/shares";

type RoleSelectProps = {
  label: string;
  value: ListRole;
  disabled?: boolean;
  onChange: (role: ListRole) => void;
};

/** What a person in a list may do: change its tasks, or only see them. */
export function RoleSelect({ label, value, disabled, onChange }: RoleSelectProps) {
  return (
    <select
      aria-label={label}
      className="text-field w-auto"
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value as ListRole)}
    >
      <option value="editor">Can edit</option>
      <option value="viewer">Can view</option>
    </select>
  );
}
