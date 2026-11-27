// The emoji panel under the message box.
import { el } from "./ui.js";

const GROUPS = [
  ["😀", "😀 😃 😄 😁 😆 😅 🤣 😂 🙂 😉 😊 😇 🥰 😍 🤩 😘 😗 😚 😋 😛 😜 🤪 😝 🤗 🤭 🤫 🤔 🤐 🤨 😐 😑 😶 😏 😒 🙄 😬 😌 😔 😪 🤤 😴 😷 🤒 🤕 🤢 🤧 🥵 🥶 🥴 😵 🤯 🤠 🥳 😎 🤓 🧐 😕 😟 🙁 😮 😯 😲 😳 🥺 😦 😧 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 😈 💀 🤡 👻 👽 🤖 💩"],
  ["👋", "👋 🤚 🖐️ ✋ 🖖 👌 🤌 🤏 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ 👍 👎 ✊ 👊 🤛 🤜 👏 🙌 👐 🤲 🤝 🙏 ✍️ 💪 🦾 👀 👁️ 👅 👄 🧠 👶 🧒 👦 👧 🧑 👨 👩 🧓 👴 👵 🙋 🙇 🤦 🤷 💁 🙆 🙅 👪 👨‍👩‍👧 👨‍👩‍👧‍👦 💑 💏"],
  ["❤️", "❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 ♥️ 💋 💌 💐 🌹 🥀 🌷 🌸 💮 🏵️ 🌺 🌻 🌼 ✨ 🌟 ⭐ 💫 🔥 💯 🎉 🎊 🎁 🎈 🎂 🍰 🥂 🍾"],
  ["🐶", "🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🙈 🙉 🙊 🐔 🐧 🐦 🐤 🦆 🦅 🦉 🐺 🐴 🦄 🐝 🦋 🐌 🐞 🐢 🐍 🐙 🐠 🐟 🐬 🐳 🦈 🐊 🐘 🦒 🐪 🐄 🐖 🐑 🐐 🐓 🐕 🐈 🌳 🌴 🌵 🍀 🍁 🍂 🌈 ☀️ 🌤️ ⛅ 🌧️ ⛈️ ❄️ ☃️ 🌙 🌊"],
  ["🍔", "🍎 🍊 🍋 🍌 🍉 🍇 🍓 🫐 🍈 🍒 🍑 🥭 🍍 🥥 🥝 🍅 🥑 🥦 🥬 🥒 🌶️ 🌽 🥕 🧄 🧅 🥔 🍠 🥐 🍞 🥖 🧀 🥚 🍳 🥞 🥓 🍗 🍖 🌭 🍔 🍟 🍕 🥪 🌮 🌯 🥗 🍝 🍜 🍲 🍛 🍣 🍱 🥟 🍤 🍙 🍚 🍘 🍢 🍡 🍧 🍨 🍦 🥧 🧁 🍫 🍬 🍭 🍮 🍯 🍼 🥛 ☕ 🍵 🧋 🥤 🍺 🍻 🍷"],
  ["⚽", "⚽ 🏀 🏈 ⚾ 🎾 🏐 🏉 🎱 🏓 🏸 🥊 🥋 ⛳ 🎣 🎽 🛹 ⛸️ 🏆 🥇 🥈 🥉 🏅 🎮 🎲 🧩 🎯 🎳 🎤 🎧 🎸 🎹 🥁 🎺 🎻 🎬 🎨 📷 📸 📱 💻 ⌚ 📺 📻 ⏰ 💡 📚 ✏️ 📝 💼 🎒 👓 🕶️ 👗 👕 👖 👟 👠 💍 💎 💰 💵 🧧 🛍️ 🏠 🏡 🏢 🏫 🏥 🛕 ⛪ 🕌 ✈️ 🚗 🚕 🚌 🚲 🛵 🚀 ⛵ 🚢 🗺️ 🇲🇲 🇰🇷"],
  ["✅", "✅ ☑️ ✔️ ❌ ❎ ➕ ➖ ❓ ❗ ‼️ ⁉️ 💤 💢 💬 💭 🗯️ ♻️ ⚠️ 🚫 ⛔ 🔞 📵 🔔 🔕 🎵 🎶 ➡️ ⬅️ ⬆️ ⬇️ 🔄 🔁 ▶️ ⏸️ ⏹️ ⏺️ 🆗 🆕 🆓 🆒 🆘 ℹ️ 🔟 💲 ©️ ®️ ™️ 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪ 🟥 🟩 🟦"],
];

const RECENT_KEY = "recentEmoji";

function recent() {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
  } catch {
    return [];
  }
}

function remember(emoji) {
  const list = [emoji, ...recent().filter((e) => e !== emoji)].slice(0, 32);
  localStorage.setItem(RECENT_KEY, JSON.stringify(list));
}

/** Fills the panel; onPick(emoji) inserts it. */
export function renderEmojiPanel(panel, onPick) {
  const grid = el("div", { class: "emoji-grid" });
  const tabs = el("div", { class: "emoji-tabs" });
  const groups = [["🕘", recent().join(" ")], ...GROUPS].filter(([, list]) => list.trim());

  const showGroup = (index) => {
    [...tabs.children].forEach((tab, i) => tab.classList.toggle("active", i === index));
    const list = groups[index][1].split(" ").filter(Boolean);
    grid.replaceChildren(...list.map((emoji) =>
      el("button", {
        type: "button",
        onclick: () => {
          remember(emoji);
          onPick(emoji);
        },
      }, emoji)));
    grid.scrollTop = 0;
  };

  groups.forEach(([label], index) => tabs.append(el("button", { type: "button", onclick: () => showGroup(index) }, label)));
  panel.replaceChildren(tabs, grid);
  showGroup(groups.length > GROUPS.length ? 0 : 0);
}
