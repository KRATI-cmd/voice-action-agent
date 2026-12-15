import { useEffect, useState } from "react";
import { contactsApi, type Contact } from "../api";

/** Saved contacts: say "email Priya" or "email my manager" and the saved address is used instead of a spoken one. */
export function Contacts() {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<Contact[]>([]);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [aliases, setAliases] = useState("");
  const [error, setError] = useState("");

  useEffect(() => { if (open) contactsApi.list().then(setList).catch((e) => setError(e.message)); }, [open]);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    try {
      setList(await contactsApi.add({ name, email, aliases: aliases.split(",").map((a) => a.trim()).filter(Boolean) }));
      setName(""); setEmail(""); setAliases("");
    } catch (err) { setError(err instanceof Error ? err.message : "Could not save"); }
  };

  return (
    <section className="contacts">
      <button className="link" onClick={() => setOpen(!open)} aria-expanded={open}>👤 Contacts ({open ? "hide" : "show"})</button>
      {open && (
        <div className="card">
          {list.length === 0 && <p className="muted">No contacts yet. Add one so you can say “email Priya”.</p>}
          <ul>
            {list.map((c) => (
              <li key={c.id}>
                <span><b>{c.name}</b> · {c.email}{c.aliases.length > 0 && <small className="muted"> ({c.aliases.join(", ")})</small>}</span>
                <button aria-label={`Delete ${c.name}`} onClick={() => contactsApi.remove(c.id).then(setList).catch((e) => setError(e.message))}>✕</button>
              </li>
            ))}
          </ul>
          <form onSubmit={add} aria-label="Add contact">
            <label>Name<input value={name} onChange={(e) => setName(e.target.value)} required /></label>
            <label>Email<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
            <label>Also called (optional, comma separated)<input value={aliases} onChange={(e) => setAliases(e.target.value)} placeholder="boss, my manager" /></label>
            {error && <p className="warn">{error}</p>}
            <button type="submit" className="primary">Save contact</button>
          </form>
        </div>
      )}
    </section>
  );
}
