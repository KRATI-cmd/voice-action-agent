import "@testing-library/jest-dom/vitest";

// jsdom doesn't define this; real browsers do (false on plain http except localhost).
Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
