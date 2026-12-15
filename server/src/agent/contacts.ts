import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { log } from "../logger.js";

export interface Contact {
  id: string;
  name: string;
  email: string;
  /** Other ways you say it: "boss", "my manager", "hr". */
  aliases: string[];
}

export type Resolution =
  | { status: "found"; contact: Contact }
  | { status: "ambiguous"; matches: Contact[] }
  | { status: "none" };

const clean = (s: string) =>
  s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\b(my|the|our|to|mr|mrs|ms|dr)\b/g, " ").replace(/\s+/g, " ").trim();

/**
 * Saved contacts, mirrored to a JSON file. Voice recognition garbles addresses but handles a short name
 * well, so "email Priya" resolves here instead of being guessed letter by letter.
 */
export class ContactStore {
  private contacts: Contact[] = [];

  constructor(private readonly file?: string) {
    if (file) this.load();
  }

  list(): Contact[] {
    return [...this.contacts].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Names and aliases only (no addresses), for the model's prompt. */
  spokenNames(): string[] {
    return this.contacts.flatMap((c) => [c.name, ...c.aliases]);
  }

  add(input: { name: string; email: string; aliases?: string[] }): Contact {
    const email = input.email.trim().toLowerCase();
    const name = input.name.trim();
    const aliases = (input.aliases ?? []).map((a) => a.trim()).filter(Boolean);
    const existing = this.contacts.find((c) => c.email === email);
    if (existing) {
      Object.assign(existing, { name, aliases }); // same address: update rather than duplicate
      this.persist();
      return existing;
    }
    const contact: Contact = { id: crypto.randomUUID(), name, email, aliases };
    this.contacts.push(contact);
    this.persist();
    return contact;
  }

  remove(id: string): boolean {
    const before = this.contacts.length;
    this.contacts = this.contacts.filter((c) => c.id !== id);
    if (this.contacts.length === before) return false;
    this.persist();
    return true;
  }

  /**
   * "priya", "my manager", "Priya Sharma" -> contact. Exact name/alias wins; otherwise every spoken
   * word must appear in the contact's name/alias. More than one candidate is reported, never guessed.
   */
  resolve(spoken: string): Resolution {
    const q = clean(spoken);
    if (!q) return { status: "none" };
    const labels = (c: Contact) => [c.name, ...c.aliases].map(clean).filter(Boolean);

    const exact = this.contacts.filter((c) => labels(c).includes(q));
    if (exact.length === 1) return { status: "found", contact: exact[0] };
    if (exact.length > 1) return { status: "ambiguous", matches: exact };

    const words = q.split(" ");
    const partial = this.contacts.filter((c) =>
      labels(c).some((l) => {
        const have = new Set(l.split(" "));
        return words.every((w) => have.has(w));
      })
    );
    if (partial.length === 1) return { status: "found", contact: partial[0] };
    if (partial.length > 1) return { status: "ambiguous", matches: partial };
    return { status: "none" };
  }

  private load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file!, "utf8"));
      if (Array.isArray(data?.contacts)) this.contacts = data.contacts;
    } catch (error: any) {
      if (error?.code !== "ENOENT") log.warn("contacts_load_failed", { error });
    }
  }

  private persist() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ contacts: this.contacts }, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (error) {
      log.warn("contacts_persist_failed", { error });
    }
  }
}

// Set CONTACTS_PATH="" to keep contacts in memory only (tests do this).
const configured = process.env.CONTACTS_PATH;
const file = configured === undefined ? "./data/contacts.json" : configured;
export const contactStore = new ContactStore(file ? path.resolve(process.cwd(), file) : undefined);
