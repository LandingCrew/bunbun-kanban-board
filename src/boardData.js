// Helpers for board data that don't depend on React.

export function replaceCharacter(string, index, replacement) {
  return (
    string.slice(0, index) +
    replacement +
    string.slice(index + replacement.length)
  );
}

export function downloadText(fileName, text) {
  const element = document.createElement("a");
  element.setAttribute(
    "href",
    "data:text/plain;charset=utf-8," + encodeURIComponent(text)
  );
  element.setAttribute("download", fileName);
  element.style.display = "none";
  document.body.appendChild(element);
  element.click();
  document.body.removeChild(element);
}

const isRecord = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const isId = (x) => typeof x === "string" || typeof x === "number";

/**
 * Turns board data (an export file, or what's in localStorage) into a containers
 * array, accepting a bare array or { containers }. Throws if it isn't a board.
 */
export function parseContainers(raw) {
  const data = typeof raw === "string" ? JSON.parse(raw) : raw;
  const containers = Array.isArray(data) ? data : data?.containers;
  const valid =
    Array.isArray(containers) &&
    containers.every(
      (c) =>
        isRecord(c) &&
        isId(c.id) &&
        (c.cards === undefined ||
          (Array.isArray(c.cards) &&
            c.cards.every((card) => isRecord(card) && isId(card.id))))
    );
  if (!valid) throw new Error("it doesn't look like a bunbun board export.");
  return containers.map((c) => ({
    ...c,
    title: c.title ?? "",
    cards: (c.cards ?? []).map((card) => ({
      title: "",
      message: "",
      ...card,
      containerId: c.id,
      images: Array.isArray(card.images) ? card.images : [],
    })),
  }));
}

export const DEFAULT_NAMESPACE = "default";

// The board shown is picked by the URL hash: #/<namespace>, or the default board.
export function namespaceFromHash(hash = window.location.hash) {
  const match = hash.match(/^#\/([^/?#]+)/);
  if (!match) return DEFAULT_NAMESPACE;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return DEFAULT_NAMESPACE;
  }
}

export const hashFor = (namespace) =>
  namespace === DEFAULT_NAMESPACE ? "#/" : `#/${encodeURIComponent(namespace)}`;
