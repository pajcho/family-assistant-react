import { describe, expect, it } from "vitest";

import { fold, resolveByName } from "./names.ts";

const members = [
  { id: "m1", name: "Nikola" },
  { id: "m2", name: "Jelena" },
  { id: "m3", name: "Luca" },
  { id: "m4", name: "Bianca" },
  { id: "m5", name: "Đurđa" },
  { id: "m6", name: "Luka" },
];

describe("fold", () => {
  it("lowercases and folds Serbian diacritics, đ to dj", () => {
    expect(fold("Čačak Šešir Žika Ćuk")).toBe("cacak sesir zika cuk");
    expect(fold("Đurđa")).toBe("djurdja");
    expect(fold("  Hor, (petak)! ")).toBe("hor petak");
  });
});

describe("resolveByName", () => {
  it("finds by id first", () => {
    expect(resolveByName(members, "m3", "member").name).toBe("Luca");
  });

  it("matches the name without diacritics, in any case", () => {
    expect(resolveByName(members, "durdja", "member").id).toBe("m5");
    expect(resolveByName(members, "Durda", "member").id).toBe("m5");
    expect(resolveByName(members, "LUKA", "member").id).toBe("m6");
  });

  it("prefers the exact name over a folded match", () => {
    const lists = [
      { id: "l1", name: "Kupovina" },
      { id: "l2", name: "kupovina" },
    ];
    expect(resolveByName(lists, "kupovina", "list").id).toBe("l2");
  });

  it("lists the members when nothing matches", () => {
    expect(() => resolveByName(members, "Lu", "member")).toThrow(
      'No member called "Lu". Members: Nikola, Jelena, Luca, Bianca, Đurđa, Luka.',
    );
  });

  it("uses the right plural for an activity or category", () => {
    expect(() => resolveByName([{ id: "a1", name: "Hor" }], "Plivanje", "activity")).toThrow(
      'No activity called "Plivanje". Activities: Hor.',
    );
  });

  it("refuses a name more than one item carries, with their ids", () => {
    const twins = [
      { id: "c1", name: "Hrana" },
      { id: "c2", name: "hrana" },
    ];
    expect(() => resolveByName(twins, "HRANA", "category")).toThrow(
      'More than one category is called "HRANA": Hrana (c1), hrana (c2). Pass the id instead.',
    );
  });
});
