import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { MemberDetail } from "@/components/family/MemberDetail";
import type { Profile } from "@/types/database";

// The pane's hooks reach `@/lib/supabase`, which throws at import time without
// env vars (fine locally, fatal on CI). Each is a standalone factory, never
// `importOriginal`, which would pull the real module in anyway.
const h = vi.hoisted(() => ({
  disableLogin: vi.fn<(profileId: string, options?: { onSuccess?: () => void }) => void>(),
  idle: () => ({ mutate: () => {}, mutateAsync: async () => null, isPending: false }),
}));

vi.mock("@/hooks/useFamilyLogin", () => ({
  useCreateMemberLogin: h.idle,
  useDisableMemberLogin: () => ({ mutate: h.disableLogin, isPending: false }),
}));

vi.mock("@/hooks/useFamilyMembers", () => ({
  useDeleteFamilyMember: h.idle,
  useSetMemberAdmin: h.idle,
  useUpdateMemberName: h.idle,
  useUpdateProfileColor: h.idle,
  useUpdateMemberAvatarEmoji: h.idle,
}));

vi.mock("@/hooks/useSchoolShifts", () => ({
  useDeleteSchoolShiftAnchor: h.idle,
  useUpsertSchoolShiftAnchor: h.idle,
}));

vi.mock("@/hooks/useMemberAvatarStyle", () => ({
  useMemberAvatarStyleValue: () => "initials",
}));

// Kid mode has its own tests and its own hooks; here it only has to stay out
// of the way.
vi.mock("@/components/family/KidAccessSection", () => ({
  KidAccessSection: () => null,
}));

// The confirm is a drawer on phones and a dialog from 640 px up. Pin the
// dialog, which jsdom renders without the drawer's drag and transition logic.
beforeAll(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: true,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
});

afterAll(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  h.disableLogin.mockClear();
});

function profile(overrides: Partial<Profile> & Pick<Profile, "id">): Profile {
  return {
    family_id: "fam-1",
    full_name: null,
    first_name: "Član",
    last_name: null,
    avatar_url: null,
    color: null,
    is_admin: false,
    onboarding_hidden_at: null,
    nav_slots: null,
    accent: null,
    avatar_emoji: null,
    member_avatar_style: null,
    has_login: false,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const jelena = profile({ id: "member-1", first_name: "Jelena", has_login: true });

function renderPane() {
  return render(
    <MemberDetail member={jelena} isStudent={false} currentUserId="admin-1" adminCount={1} />,
  );
}

describe("MemberDetail: turning a login off", () => {
  it("asks first, and Odustani leaves the login alone", () => {
    renderPane();
    fireEvent.click(screen.getByRole("button", { name: "Ugasi nalog" }));

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Ugasiti nalog?")).toBeInTheDocument();
    expect(within(dialog).getByText(/^Jelena više neće moći da se prijavi/)).toBeInTheDocument();
    expect(within(dialog).getByText(/zadaci „Samo ja" .+ trajno obrisani\.$/)).toBeInTheDocument();
    expect(h.disableLogin).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Odustani" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(h.disableLogin).not.toHaveBeenCalled();
  });

  it("turns the login off once confirmed", () => {
    renderPane();
    fireEvent.click(screen.getByRole("button", { name: "Ugasi nalog" }));
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Ugasi nalog" }),
    );

    expect(h.disableLogin).toHaveBeenCalledTimes(1);
    expect(h.disableLogin).toHaveBeenCalledWith("member-1", expect.anything());
  });
});
