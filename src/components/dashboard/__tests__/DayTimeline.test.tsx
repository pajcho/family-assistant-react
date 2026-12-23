import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Each of these reaches the Supabase client at import time, which throws
// without env vars, and none of them has a say in what a birthday chip prints.
vi.mock("@/hooks/useAgenda", () => ({ agendaItemKey: () => "key" }));
vi.mock("@/hooks/useFamilyMembers", () => ({
  useFamilyMembers: () => ({ byId: new Map() }),
}));
vi.mock("@/hooks/useMemberAvatarStyle", () => ({ useMemberEmoji: () => () => undefined }));
vi.mock("@/components/common/MemberBadges", () => ({ MemberBadges: () => null }));
vi.mock("@/components/tasks/TaskRow", () => ({ TaskRow: () => null }));

import { DayTimeline } from "@/components/dashboard/DayTimeline";
import type { AgendaItem } from "@/hooks/useAgenda";
import type { Birthday } from "@/types/database";

describe("DayTimeline birthday chip", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 7, 4, 17, 36));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("counts the birthday they have today, not the next one", () => {
    const item: AgendaItem = {
      kind: "birthday",
      date: "2026-08-04",
      sortKey: 0,
      birthday: { id: "b1", name: "Ana", birth_date: "2025-08-04" } as Birthday,
    };
    render(<DayTimeline items={[item]} onSelect={() => {}} />);
    expect(screen.getByText("1. rođendan")).toBeInTheDocument();
  });
});
