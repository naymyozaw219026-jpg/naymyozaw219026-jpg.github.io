// One live connection for database changes the user is allowed to see (messages, calls, group call people).
// Other files register with onChange("messages" | "calls", fn) and onReconnect(fn).
import { sb } from "./db.js";

const handlers = { messages: new Set(), calls: new Set(), message_reactions: new Set(), conversation_members: new Set(), call_participants: new Set() };
const reconnectHandlers = new Set();
let channel = null;
let hadConnection = false;

export function onChange(table, fn) {
  handlers[table].add(fn);
}

/** Called when the connection comes back after a drop: fetch whatever arrived meanwhile. */
export function onReconnect(fn) {
  reconnectHandlers.add(fn);
}

export function startRealtime() {
  stopRealtime();
  hadConnection = false;
  channel = sb
    .channel("db-changes", { config: { private: true } })   // web 1.12.1: logged in only (REALTIME-PLAN.md)
    .on("postgres_changes", { event: "*", schema: "public", table: "messages" }, (payload) =>
      handlers.messages.forEach((fn) => safely(fn, payload)))
    .on("postgres_changes", { event: "*", schema: "public", table: "calls" }, (payload) =>
      handlers.calls.forEach((fn) => safely(fn, payload)))
    .on("postgres_changes", { event: "*", schema: "public", table: "message_reactions" }, (payload) =>
      handlers.message_reactions.forEach((fn) => safely(fn, payload)))
    .on("postgres_changes", { event: "*", schema: "public", table: "conversation_members" }, (payload) =>
      handlers.conversation_members.forEach((fn) => safely(fn, payload)))
    // group calls: who rings, joins, leaves (only calls I am in — the database rules decide)
    .on("postgres_changes", { event: "*", schema: "public", table: "call_participants" }, (payload) =>
      handlers.call_participants.forEach((fn) => safely(fn, payload)))
    .subscribe((status) => {
      if (status !== "SUBSCRIBED") return;
      if (hadConnection) reconnectHandlers.forEach((fn) => safely(fn));
      hadConnection = true;
    });
}

export function stopRealtime() {
  if (channel) sb.removeChannel(channel);
  channel = null;
}

function safely(fn, arg) {
  try {
    fn(arg);
  } catch (error) {
    console.error(error);
  }
}
