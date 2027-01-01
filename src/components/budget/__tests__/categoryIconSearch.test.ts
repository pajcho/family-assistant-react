import { describe, expect, it } from "vitest";

import { searchCategoryIcons } from "@/components/budget/categoryIconSearch";
import { CATEGORY_ICON_KEYS } from "@/components/budget/categoryIcons";

describe("searchCategoryIcons", () => {
  it.each([
    ["Namirnice", "cart"],
    ["Kafići i restorani", "utensils"],
    ["Hrana za psa", "dog"],
    ["Poklone", "gift"],
    ["tereta", "dumbbell"],
  ])("puts the best icon for %s first", (term, icon) => {
    expect(searchCategoryIcons(term)[0]).toBe(icon);
  });

  it("finds the same icons without diacritics, with đ typed as dj or d", () => {
    const icons = searchCategoryIcons("Rođendan");
    expect(icons).toEqual(["cake", "gift", "party", "balloon"]);
    expect(searchCategoryIcons("rodjendan")).toEqual(icons);
    expect(searchCategoryIcons("rodendan")).toEqual(icons);
  });

  it("gives every icon for an empty search and none for an unknown word", () => {
    expect(searchCategoryIcons("  ")).toEqual(CATEGORY_ICON_KEYS);
    expect(searchCategoryIcons("qwerty")).toEqual([]);
  });
});

describe("CATEGORY_ICON_KEYS", () => {
  // Saved categories hold these keys. Without its key, a category turns into a plain tag.
  it("keeps every key from before the longer list", () => {
    const saved =
      "cart bolt academic truck heart ticket tag home cake gift phone wifi film book wrench sparkles banknotes card bag beaker";
    expect(CATEGORY_ICON_KEYS).toEqual(expect.arrayContaining(saved.split(" ")));
  });
});
