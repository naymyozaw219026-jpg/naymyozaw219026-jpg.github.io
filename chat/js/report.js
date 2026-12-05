// =====================================================================
// 🚩 Report a message or a person (web 1.6.3, SAFETY-PLAN.md). Store rules for chat apps: people
// must be able to report and block. The report goes to the database (only the app owner reads it)
// and the owner's phone gets a notification; the reported person is never told.
// =====================================================================
import { rpc } from "./db.js";
import { el, toast, errorText, confirmDialog } from "./ui.js";
import { t } from "./i18n.js";
import { notifyReport } from "./push.js";
import { loadChats } from "./chats.js";

const REASONS = ["spam", "harassment", "inappropriate", "scam", "other"];

/**
 * message: { id, senderName } (someone else's message) — or person: { id, name } (someone I share a
 * chat with). conversationId: the chat on screen (it shows "blocked" when "Also block" was chosen).
 * Returns true when the report was sent.
 */
export async function openReport({ message = null, person = null, conversationId = null }) {
  const name = person?.name || message?.senderName || t("someone");
  let reason = "";
  const reasons = el("div", { class: "choice report-reasons" }, ...REASONS.map((value) => {
    const input = el("input", { type: "radio", name: "report-reason", value });
    input.addEventListener("change", () => {
      if (input.checked) reason = value;
    });
    return el("label", {}, input, " ", t(`reportReason_${value}`));
  }));
  const note = el("textarea", { class: "report-note", maxlength: 500, rows: 2, placeholder: t("reportNote") });
  const block = el("input", { type: "checkbox", class: "report-block" });
  const form = el("div", { class: "report-form" }, reasons, note,
    el("label", { class: "report-block-row" }, block, " ", t("reportAlsoBlock", { name })));

  // a reason must be picked: ask again (with what was already chosen) until it is, or cancelled
  for (;;) {
    const ok = await confirmDialog({
      title: message ? t("reportMessageTitle") : t("reportPersonTitle", { name }),
      text: t("reportText"),
      ok: t("reportSend"),
      danger: true,
      extra: form,
    });
    if (!ok) return false;
    if (reason) break;
    toast(t("reportPickReason"));
  }

  try {
    const id = await rpc("report", {
      p_user: message ? null : person.id,
      p_message: message ? message.id : null,
      p_reason: reason,
      p_note: note.value.trim() || null,
      p_block: block.checked,
    });
    notifyReport(id);
    toast(t("reportThanks"), 4000);
    if (block.checked) {
      await loadChats();
      document.dispatchEvent(new CustomEvent("blockchange", { detail: { conversationId } }));
    }
    return true;
  } catch (error) {
    toast(/too many reports/i.test(error?.message || "") ? t("errTooManyReports") : errorText(error));
    return false;
  }
}
