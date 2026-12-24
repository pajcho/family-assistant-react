import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { ListFormDialog, type ListFormDialogProps } from "@/components/tasks/ListFormDialog";
import type { List } from "@/types/database";

/**
 * A copy is a new list, but its form is filled from the list it is copied from, id
 * included. Sending that id would write the copy over the original.
 */

const list = { id: "original", name: "Šoping", scope: "family" } as List;

/** Saves the form twice, as after an error, and returns the ids it sent. */
function saveTwice(mode: ListFormDialogProps["mode"], button: string) {
  const onSubmit = vi.fn<ListFormDialogProps["onSubmit"]>();
  render(
    <ListFormDialog open onOpenChange={() => {}} list={list} mode={mode} onSubmit={onSubmit} />,
  );
  fireEvent.click(screen.getByRole("button", { name: button }));
  fireEvent.click(screen.getByRole("button", { name: button }));
  return onSubmit.mock.calls.map(([payload]) => payload.id);
}

it("gives a copy an id of its own, the same one when it is saved again", () => {
  const [first, second] = saveTwice("duplicate", "Dupliraj");
  expect(first).toBeTruthy();
  expect(first).not.toBe("original");
  expect(second).toBe(first);
});

it("keeps the id of a list that is edited", () => {
  expect(saveTwice("edit", "Sačuvaj izmene")).toEqual(["original", "original"]);
});
