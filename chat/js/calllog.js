// The "Calls" tab: call history with All / Missed / Outgoing / Incoming filters, and call back.
import { sb, state } from "./db.js";
import { $, $$, el, icon, avatar, personOf, formatListTime, formatDuration, errorText, debounce, toast } from "./ui.js";
import { t } from "./i18n.js";
import { startCall } from "./calls.js";
import { getConversation } from "./chats.js";
import { groupAvatar } from "./groups.js";

let calls = [];
let loaded = false;
let filter = "all";

export function initCalls() {
  $$("#call-filters .chip").forEach((chip) =>
    chip.addEventListener("click", () => {
      filter = chip.dataset.filter;
      $$("#call-filters .chip").forEach((c) => c.classList.toggle("active", c === chip));
      render();
    }));
}

/** A call I did not pick up. */
export function isMissed(call) {
  return !call.outgoing && ["missed", "cancelled", "busy"].includes(call.status);
}

export async function showCalls() {
  render();
  await loadCalls();
  // Opening the tab clears the "missed calls" badge.
  localStorage.setItem(`callsSeenAt:${state.me.id}`, new Date().toISOString());
  updateBadge();
}

export async function loadCalls() {
  if (!state.me) return;
  const { data, error } = await sb.rpc("my_calls");
  if (error) {
    if (!loaded) toast(errorText(error));
    return;
  }
  calls = data || [];
  loaded = true;
  render();
  updateBadge();
}

export const refreshCalls = debounce(loadCalls, 500);

function updateBadge() {
  const seen = localStorage.getItem(`callsSeenAt:${state.me?.id}`) || "1970-01-01";
  const count = calls.filter((c) => isMissed(c) && c.created_at > seen).length;
  const badge = $("#tab-badge-calls");
  badge.hidden = !count || !$("#screen-calls").hidden;
  badge.textContent = String(count);
}

function render() {
  const shown = calls.filter((c) =>
    filter === "all" ? true :
    filter === "missed" ? isMissed(c) :
    filter === "outgoing" ? c.outgoing :
    !c.outgoing);
  $("#call-list").replaceChildren(...shown.map(row));
  $("#call-list-empty").hidden = !loaded || shown.length > 0;
}

/** "Video call · 5:23", "Missed voice call", "Declined", ... */
export function callLabel(call) {
  const kind = call.is_group ? t(call.kind === "video" ? "groupVideoCall" : "groupVoiceCall")
    : call.kind === "video" ? t("videoCall") : t("voiceCall");
  if (isMissed(call)) return t("missedCallKind", { kind });
  const duration = call.answered_at && call.ended_at
    ? (new Date(call.ended_at) - new Date(call.answered_at)) / 1000 : 0;
  switch (call.status) {
    case "ended": return `${kind} · ${formatDuration(duration)}`;
    case "declined": return `${kind} · ${t(call.outgoing ? "callDeclinedByThem" : "callDeclinedByMe")}`;
    case "missed":
    case "cancelled": return `${kind} · ${t("callNoAnswer")}`;
    case "busy": return `${kind} · ${t("callBusy")}`;
    case "failed": return `${kind} · ${t("callFailed")}`;
    default: return kind;
  }
}

function row(call) {
  const missed = isMissed(call);
  const direction = missed ? "missed" : call.outgoing ? "outgoing" : "incoming";
  // a group call: the group (or the people, for a one-to-one call that grew); its chat may not be mine
  const mine = !call.is_group || Boolean(getConversation(call.conversation_id));
  const face = call.is_group
    ? groupAvatar({ id: call.conversation_id, title: call.other_display_name, photo_url: call.other_avatar_url })
    : avatar(personOf(call, "other_"));
  return el("li", {},
    el("div", { class: "row" },
      face,
      el(mine ? "a" : "div", { class: "row-main", href: mine ? `#/chat/${call.conversation_id}` : undefined },
        el("div", { class: "row-top" },
          el("span", { class: "row-name", style: missed ? { color: "var(--danger)" } : undefined }, call.other_display_name)),
        el("div", { class: "row-bottom" },
          el("span", { class: `row-sub ${missed ? "missed" : ""}` },
            icon(direction), callLabel(call), " · ", formatListTime(new Date(call.created_at))))),
      mine && el("button", {
        class: "icon-btn row-action",
        type: "button",
        "aria-label": call.kind === "video" ? t("videoCall") : t("voiceCall"),
        onclick: () => startCall(call.conversation_id, call.kind),
      }, icon(call.kind === "video" ? "video" : "phone"))));
}
