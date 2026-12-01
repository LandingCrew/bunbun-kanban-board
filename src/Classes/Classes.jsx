import { COLORS } from "./Colors";

// crypto.randomUUID only exists in secure contexts (https or localhost), so the
// app would break when opened over plain http on a LAN address. Fall back to
// building a v4 UUID from crypto.getRandomValues, which works everywhere.
export function uuid() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export class CardClass {
  constructor(title, message, containerId, images, color) {
    this.id = uuid();
    this.title = title;
    this.message = message;
    this.containerId = containerId;
    this.images = images;
    this.color = color;
  }
}

export class ContainerClass {
  constructor(title) {
    this.id = uuid();
    this.title = title;
    this.cards = [];
  }
}
