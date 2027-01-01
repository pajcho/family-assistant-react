import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { CategoryBreakdownRow } from "@/components/budget/CategoryBreakdownRow";

/** Renders one category that spent `total` this month and returns its row. */
function renderRow(total: number, limit: number | null) {
  render(
    <CategoryBreakdownRow
      row={{ key: "cat-1", name: "Namirnice", color: "#22c55e", icon: "cart", total, count: 27 }}
      limit={limit}
      scaleMax={100_000}
      onOpen={vi.fn<() => void>()}
    />,
  );
  return screen.getByRole("button");
}

describe("CategoryBreakdownRow", () => {
  it("says what was spent, the limit, and by how much it was passed", () => {
    const row = renderRow(64_218.45, 30_000);

    expect(row).toHaveTextContent("Namirnice · 27");
    expect(row).toHaveTextContent("64.218,45RSD");
    expect(row).toHaveTextContent("Limit 30.000RSD");
    expect(row).toHaveTextContent("Preko za 34.218RSD");
  });

  it("does not say that a limit spent to the last dinar was passed", () => {
    const row = renderRow(30_000, 30_000);

    expect(row).toHaveTextContent("Limit 30.000RSD");
    expect(row).not.toHaveTextContent("Preko za");
  });

  it("has no limit line for a category without a limit", () => {
    expect(renderRow(64_218.45, null)).not.toHaveTextContent("Limit");
  });
});
