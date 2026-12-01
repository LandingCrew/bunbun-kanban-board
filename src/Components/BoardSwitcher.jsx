import { useState } from "react";
import ReactDom from "react-dom";
import { CaretDown, Kanban, Plus, X } from "@phosphor-icons/react";
import { useGlobalContext } from "../GlobalContext";
import { DEFAULT_NAMESPACE, hashFor } from "../boardData";

const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;

async function request(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${method} ${url}: ${res.status}`);
  return data;
}

// Lists the boards (namespaces), switches between them, and creates new ones.
export default function BoardSwitcher() {
  const { namespace } = useGlobalContext();
  const [isOpen, setIsOpen] = useState(false);
  const [namespaces, setNamespaces] = useState(null);
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [error, setError] = useState(null);
  const [coords, setCoords] = useState(null);

  async function refresh() {
    try {
      setNamespaces((await request("GET", "/api/namespaces")).namespaces);
    } catch (err) {
      setError(err.message);
    }
  }

  function open(event) {
    setCoords(event.currentTarget.getBoundingClientRect());
    setError(null);
    setIsOpen(true);
    refresh();
  }

  function close() {
    setIsOpen(false);
    setName("");
    setPath("");
    setError(null);
  }

  async function create(event) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!NAME_PATTERN.test(trimmed)) {
      setError("Use lowercase letters, digits, - and _, starting with a letter or digit.");
      return;
    }
    try {
      await request("POST", "/api/namespaces", { name: trimmed, path: path.trim() || undefined });
      close();
      window.location.assign(hashFor(trimmed));
    } catch (err) {
      setError(err.message);
    }
  }

  async function remove(ns) {
    const ok = window.confirm(
      `Remove "${ns.name}" from the list? Its board file stays on disk:\n${ns.file}`
    );
    if (!ok) return;
    try {
      await request("DELETE", `/api/namespaces/${encodeURIComponent(ns.name)}`);
      if (ns.name === namespace) window.location.assign(hashFor(DEFAULT_NAMESPACE));
      refresh();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <>
      <button
        id="boardSwitcher"
        className="flex items-center gap-2 p-1 px-2 text-white hover:bg-gray-700 rounded-md hover:text-violet-400 transition-all duration-100"
        onClick={open}
        title="Switch board"
      >
        <Kanban size={22} />
        <span className="font-semibold">{namespace}</span>
        <CaretDown size={14} />
      </button>
      {isOpen &&
        ReactDom.createPortal(
          <>
            <div className="fixed top-0 left-0 z-10 w-full h-full" onClick={close} />
            <div
              className="absolute z-20 w-80 p-2 rounded-md bg-gray-775 shadow-md fade-in text-white"
              style={{ left: coords.left, top: coords.bottom + 6 }}
            >
              <ul className="ml-0 list-none mb-2">
                {namespaces === null && <li className="p-1 text-gray-400">Loading…</li>}
                {namespaces?.map((ns) => (
                  <li key={ns.name} className="flex items-center group">
                    <a
                      href={hashFor(ns.name)}
                      onClick={close}
                      title={ns.file}
                      className={
                        "flex-1 p-1 px-2 rounded-md hover:bg-gray-700 hover:text-violet-400 truncate " +
                        (ns.name === namespace ? "text-violet-400 font-semibold" : "")
                      }
                    >
                      {ns.name}
                    </a>
                    {ns.name !== DEFAULT_NAMESPACE && (
                      <button
                        className="p-1 rounded-md text-gray-400 hover:text-rose-400 hover:bg-gray-700"
                        onClick={() => remove(ns)}
                        title={`Remove "${ns.name}" from the list`}
                        aria-label={`Remove ${ns.name}`}
                      >
                        <X size={14} />
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              <form onSubmit={create} className="flex flex-col gap-2 pt-2 border-t border-gray-700">
                <input
                  className="p-1 px-2 rounded-md bg-gray-900 border border-gray-700 focus:outline-hidden focus:border-violet-400"
                  placeholder="New board name"
                  value={name}
                  onChange={(e) => setName(e.target.value.toLowerCase())}
                  aria-label="New board name"
                />
                <input
                  className="p-1 px-2 rounded-md bg-gray-900 border border-gray-700 text-sm focus:outline-hidden focus:border-violet-400"
                  placeholder="Board file (optional .json path)"
                  title="Absolute path of a .json file inside the data folder or a folder listed in BUNBUN_BOARD_ROOTS"
                  value={path}
                  onChange={(e) => setPath(e.target.value)}
                  aria-label="Board file path"
                />
                {error && <p className="text-sm text-rose-300 break-words">{error}</p>}
                <button
                  type="submit"
                  className="flex items-center justify-center gap-1 p-1 rounded-md bg-gray-800 hover:text-violet-400"
                >
                  <Plus size={16} /> Create board
                </button>
              </form>
            </div>
          </>,
          document.getElementById("portal")
        )}
    </>
  );
}
