import { Select, type ComboboxItem, type SelectProps } from "@mantine/core";
import { useState } from "react";

/** A Select that commits on click and keeps its menu open, so the chosen check stays visible. */
export function MemberSelect({ data, value, onChange, comboboxProps, ...props }: Omit<SelectProps, "data" | "allowDeselect" | "searchValue" | "onSearchChange" | "onDropdownClose" | "onDropdownOpen" | "dropdownOpened"> & { data: (string | ComboboxItem)[] }) {
  const [search, setSearch] = useState<string>();
  const [opened, setOpened] = useState(false);
  const selected = data.find(option => (typeof option === "string" ? option : option.value) === value);
  const label = typeof selected === "string" ? selected : selected?.label ?? "";
  const close = () => { setOpened(false); setSearch(undefined); };
  const submit = (nextValue: string) => {
    const item = data.find(option => (typeof option === "string" ? option : option.value) === nextValue);
    const option = typeof item === "string" ? { value: item, label: item } : item;
    if (!option || option.disabled || props.disabled || props.readOnly) return;
    if (nextValue === value) { close(); return; }
    // Commit once and keep the menu open so the selected check is visible.
    // Handle submission here instead of Select's automatic close/search cycle.
    setSearch(undefined);
    onChange?.(nextValue, option);
  };
  return <Select {...props} data={data} value={value} allowDeselect={false}
    dropdownOpened={opened} onDropdownOpen={() => setOpened(true)} onDropdownClose={close}
    comboboxProps={{ ...comboboxProps, onOptionSubmit: submit }}
    searchValue={search ?? label} onSearchChange={setSearch}/>;
}
