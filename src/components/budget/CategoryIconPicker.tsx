import { useId, useLayoutEffect, useRef, useState } from "react";
import { MagnifyingGlassIcon, XMarkIcon } from "@heroicons/react/24/outline";

import { FieldGroupLabel, FormInput } from "@/components/common/FormControls";
import { categoryIcon } from "@/components/budget/categoryIcons";
import { categoryIconName, searchCategoryIcons } from "@/components/budget/categoryIconSearch";
import { cn } from "@/lib/cn";

/**
 * The "Ikonica" field of the category form: a search, and under it the icons in
 * a box three rows tall that scrolls on its own. Half of the fourth row shows on
 * purpose: a phone hides the scrollbar, so that is what says there is more.
 *
 * The icons are radio buttons, so the whole box is one Tab stop and the arrow
 * keys move inside it.
 */
export function CategoryIconPicker({
  value,
  color,
  onChange,
}: {
  /** The stored key of the chosen icon. */
  value: string;
  /** The category's colour, worn by the chosen icon. */
  color: string;
  onChange: (key: string) => void;
}) {
  const id = useId();
  const [term, setTerm] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const keys = searchCategoryIcons(term);

  // The full list opens on the chosen icon, which is usually rows further down.
  // Results of a search start from the top, where the best match is.
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const chosen = term ? null : box.querySelector(":checked")?.closest("label");
    box.scrollTop = chosen ? chosen.offsetTop - (box.clientHeight - chosen.offsetHeight) / 2 : 0;
  }, [term]);

  return (
    <div>
      <FieldGroupLabel id={id}>Ikonica</FieldGroupLabel>
      <div className="relative">
        <MagnifyingGlassIcon className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <FormInput
          ref={inputRef}
          value={term}
          onChange={(e) => setTerm(e.target.value)}
          onKeyDown={(e) => {
            // Enter would save the whole form. It only puts the keyboard away.
            if (e.key !== "Enter") return;
            e.preventDefault();
            e.currentTarget.blur();
          }}
          placeholder="Pretraži ikonice…"
          aria-label="Pretraži ikonice"
          enterKeyHint="search"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          className="px-10"
        />
        {term ? (
          <button
            type="button"
            aria-label="Obriši pretragu"
            onClick={() => {
              setTerm("");
              inputRef.current?.focus();
            }}
            className="absolute inset-y-0 right-0 grid w-11 place-items-center rounded-lg text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <XMarkIcon className="size-4" />
          </button>
        ) : null}
      </div>

      {/* The box reaches into the sheet's padding, so its scrollbar runs beside
          the icons and not over the last column. `data-vaul-no-drag`: one pull
          too many at the first row would otherwise drag the sheet shut, and
          what was typed in the form would be gone. */}
      <div
        ref={boxRef}
        role="radiogroup"
        aria-labelledby={id}
        data-vaul-no-drag
        className="scrollbar-slim relative -mr-3 mt-1.5 h-43 overflow-y-auto pr-3"
      >
        {keys.length === 0 ? (
          <p className="px-0.5 py-2 text-sm text-muted-foreground">
            Nema ikonice za „{term.trim()}".
          </p>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(2.75rem,1fr))] gap-1.5">
            {keys.map((key) => {
              const Icon = categoryIcon(key);
              const name = categoryIconName(key);
              const chosen = key === value;
              return (
                <label
                  key={key}
                  title={name}
                  className={cn(
                    "relative flex h-11 cursor-pointer items-center justify-center rounded-md border transition-colors",
                    "has-focus-visible:ring-2 has-focus-visible:ring-ring has-focus-visible:ring-inset",
                    chosen
                      ? "border-accent bg-accent-soft"
                      : "border-border bg-card hover:bg-muted",
                  )}
                  style={chosen ? { color } : undefined}
                >
                  <input
                    type="radio"
                    name={id}
                    value={key}
                    checked={chosen}
                    onChange={() => onChange(key)}
                    aria-label={name}
                    className="sr-only"
                  />
                  <Icon className="size-5" />
                </label>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
