import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { CategoryIconPicker } from "@/components/budget/CategoryIconPicker";

function Picker() {
  const [icon, setIcon] = useState("cart");
  return <CategoryIconPicker value={icon} color="#22c55e" onChange={setIcon} />;
}

const search = () => screen.getByLabelText("Pretraži ikonice");
const type = (value: string) => fireEvent.change(search(), { target: { value } });
const shown = () => screen.queryAllByRole("radio").map((icon) => icon.getAttribute("aria-label"));

describe("CategoryIconPicker", () => {
  it("shows only the icons for the search, and the choice stays when the search is cleared", () => {
    render(<Picker />);
    expect(screen.getByRole("radio", { name: "Kolica" })).toBeChecked();

    type("rodjendan");
    expect(shown()).toEqual(["Torta", "Poklon", "Konfete", "Balon"]);

    fireEvent.click(screen.getByRole("radio", { name: "Balon" }));
    fireEvent.click(screen.getByRole("button", { name: "Obriši pretragu" }));
    expect(search()).toHaveValue("");
    expect(search()).toHaveFocus();
    expect(screen.getByRole("radio", { name: "Balon" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Kolica" })).not.toBeChecked();
  });

  it("says when no icon fits", () => {
    render(<Picker />);
    type("qwerty");
    expect(shown()).toEqual([]);
    expect(screen.getByText('Nema ikonice za „qwerty".')).toBeInTheDocument();
  });

  it("keeps Enter in the search from saving the form around it", () => {
    render(<Picker />);
    search().focus();
    // False means the default, which submits the form, was prevented.
    expect(fireEvent.keyDown(search(), { key: "Enter" })).toBe(false);
    expect(search()).not.toHaveFocus();
  });
});
