import "@testing-library/jest-dom/vitest";
import { createElement } from "react";
import { vi } from "vitest";

// CKEditor 5 needs a real browser layout engine, which jsdom does not provide. In unit tests
// the Scope editor is a plain textarea with the same label, value, disabled and invalid state.
vi.mock("./packages/@xts/mfe-opportunity/src/components/ScopeEditor", () => ({
  ScopeEditor: ({ value, onChange, disabled, invalid, ariaLabel, placeholder, describedBy }: {
    value: string; onChange: (html: string) => void; disabled?: boolean; invalid?: boolean; ariaLabel: string; placeholder?: string; describedBy?: string;
  }) => createElement("textarea", {
    "aria-label": ariaLabel, value, disabled, placeholder, "aria-invalid": invalid || undefined, "aria-describedby": describedBy,
    onChange: (event: { target: { value: string } }) => onChange(event.target.value),
  }),
}));
