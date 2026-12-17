const $ = (id) => document.getElementById(id);
const LABELS = { idea: "Ideas", bought: "Bought", given: "Given" };
const EMPTY = {
  idea: "No ideas here yet. Add one when it comes to you.",
  bought: "Nothing bought and waiting to be given.",
  given: "Nothing given yet. Given gifts stay here, so the same one is not given twice."
};

let me = null;
let people = [];
let ideas = [];
let status = "idea";   // the tab shown
let forWhom = null;    // the For filter: null everyone, "" the other person, or a name
let editing = null;    // the idea in the dialog (null: a new one)

function make(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== "") node.textContent = text;
  return node;
}

function button(label, className, handler, attributes = {}) {
  const node = make("button", className, label);
  node.type = "button";
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.addEventListener("click", handler);
  return node;
}

async function request(path, { method = "GET", body } = {}) {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const data = response.headers.get("content-type")?.includes("application/json") ? await response.json() : null;
  if (!response.ok) throw new Error(data?.error ?? `Request failed (${response.status}).`);
  return data;
}

function showMessage(node, message) {
  node.textContent = message;
  node.hidden = !message;
}

const nameOf = (person) => people.find(({ id }) => id === person)?.name ?? person;
const partner = () => people.find(({ id }) => id !== me.person)?.name ?? "the other";
const recipientName = (recipient) => recipient || partner();
// Other people the list has ideas for, in alphabetical order.
const others = () => [...new Set(ideas.map((idea) => idea.recipient).filter(Boolean))].sort((a, b) => a.localeCompare(b));

// The browser's own date: the day a gift is given in the household, not on the server.
function today() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

const formatDay = (day) => new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
  .format(new Date(`${day}T12:00:00Z`));
const formatPrice = (price) => new Intl.NumberFormat(undefined, { minimumFractionDigits: Number.isInteger(price) ? 0 : 2, maximumFractionDigits: 2 })
  .format(price);

function hostOf(link) {
  try {
    return new URL(link).hostname.replace(/^www\./, "");
  } catch {
    return link;
  }
}

// ---------------------------------------------------------------- the list

function renderIdea(idea) {
  const card = make("article", `idea idea-${idea.status}`);
  card.append(make("p", "idea-meta", [`For ${recipientName(idea.recipient)}`, idea.occasion].filter(Boolean).join(" · ")));
  card.append(make("h3", "", idea.title));
  const facts = make("p", "idea-facts");
  if (idea.link) {
    const link = make("a", "idea-link", `${hostOf(idea.link)} ↗`);
    link.href = idea.link;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    facts.append(link);
  }
  if (idea.price !== null) facts.append(make("span", "idea-price", formatPrice(idea.price)));
  if (facts.childNodes.length) card.append(facts);
  if (idea.notes) card.append(make("p", "idea-notes", idea.notes));
  if (idea.status === "given") card.append(make("p", "idea-day", `Given on ${formatDay(idea.givenOn)}`));

  const actions = make("div", "idea-actions");
  if (idea.status === "idea") {
    actions.append(button("Bought", "button button-small", () => setStatus(idea, "bought"), { "aria-label": `Mark ${idea.title} as bought` }));
  }
  if (idea.status === "bought") {
    actions.append(
      button("Given", "button button-primary button-small", () => setStatus(idea, "given"), { "aria-label": `Mark ${idea.title} as given today` }),
      button("Not bought", "text-button", () => setStatus(idea, "idea"))
    );
  }
  actions.append(
    button("Edit", "text-button", () => openIdea(idea)),
    button("Delete", "text-button text-button-danger", () => removeIdea(idea))
  );
  card.append(actions);
  return card;
}

function renderFilter() {
  const names = others();
  // The filter only helps once the list has ideas for someone else too.
  $("for-filter-label").hidden = names.length === 0;
  if (forWhom !== null && forWhom !== "" && !names.includes(forWhom)) forWhom = null;
  const choices = [[null, "Everyone"], ["", partner()], ...names.map((name) => [name, name])];
  $("for-filter").replaceChildren(...choices.map(([value, label], index) => {
    const option = make("option", "", label);
    option.value = String(index);
    option.selected = value === forWhom;
    return option;
  }));
  $("for-filter").onchange = () => {
    forWhom = choices[Number($("for-filter").value)][0];
    render();
  };
}

function render() {
  $("intro-copy").textContent = `Write ideas down as they come, for ${partner()} or anyone else. ${partner()} has a list of their own: you never see theirs, and they never see yours.`;
  renderFilter();
  const shown = ideas.filter((idea) => forWhom === null || idea.recipient === forWhom);
  const counts = { idea: 0, bought: 0, given: 0 };
  for (const idea of shown) counts[idea.status] += 1;
  for (const tab of $("tabs").children) {
    tab.setAttribute("aria-selected", String(tab.dataset.status === status));
    tab.textContent = `${LABELS[tab.dataset.status]} (${counts[tab.dataset.status]})`;
  }
  // As the server sorts them: the latest first, by the day given for given gifts.
  const list = shown.filter((idea) => idea.status === status)
    .sort((a, b) => (b.givenOn ?? "").localeCompare(a.givenOn ?? "") || b.createdAt.localeCompare(a.createdAt));
  const total = list.reduce((sum, idea) => sum + (idea.price ?? 0), 0);
  showMessage($("summary"), status === "bought" && total > 0 ? `${formatPrice(total)} in all, bought and not given yet.` : "");
  $("ideas").replaceChildren(...(list.length ? list.map(renderIdea) : [make("p", "empty", EMPTY[status])]));
}

async function load() {
  try {
    ({ ideas } = await request("/api/ideas"));
    showMessage($("page-error"), "");
    render();
  } catch (error) {
    showMessage($("page-error"), error.message);
  }
}

function replaceIdea(idea) {
  ideas = ideas.map((item) => item.id === idea.id ? idea : item);
  render();
}

async function setStatus(idea, next) {
  try {
    const body = next === "given" ? { status: next, givenOn: today() } : { status: next };
    replaceIdea((await request(`/api/ideas/${encodeURIComponent(idea.id)}`, { method: "PUT", body })).idea);
  } catch (error) {
    showMessage($("page-error"), error.message);
  }
}

async function removeIdea(idea) {
  if (!window.confirm(`Delete "${idea.title}"? This cannot be undone.`)) return;
  try {
    await request(`/api/ideas/${encodeURIComponent(idea.id)}`, { method: "DELETE" });
    ideas = ideas.filter((item) => item.id !== idea.id);
    render();
  } catch (error) {
    showMessage($("page-error"), error.message);
  }
}

// ---------------------------------------------------------------- the idea dialog

// For: the other person, someone already in the list, or someone else (typed).
function fillFor(recipient) {
  const select = $("idea-for");
  const names = others();
  const options = [["", partner()], ...names.map((name) => [name, name])].map(([value, label]) => {
    const option = make("option", "", label);
    option.value = value;
    return option;
  });
  const someone = make("option", "", "Someone else…");
  someone.dataset.other = "true";
  select.replaceChildren(...options, someone);
  select.value = recipient;
  $("idea-someone").value = "";
  $("idea-someone-row").hidden = true;
}

function someoneElse() {
  return $("idea-for").selectedOptions[0]?.dataset.other === "true";
}

function showGivenDay() {
  const given = $("idea-status").value === "given";
  $("idea-given-row").hidden = !given;
  if (given && !$("idea-given").value) $("idea-given").value = today();
}

function openIdea(idea) {
  editing = idea;
  $("idea-heading").textContent = idea ? "Edit the idea" : "New idea";
  $("idea-submit").textContent = idea ? "Save" : "Add";
  // A new idea is for the person the list is filtered on, or the other person.
  fillFor(idea ? idea.recipient : forWhom ?? "");
  $("idea-title").value = idea?.title ?? "";
  $("idea-link").value = idea?.link ?? "";
  $("idea-price").value = idea?.price ?? "";
  $("idea-occasion").value = idea?.occasion ?? "";
  $("idea-notes").value = idea?.notes ?? "";
  $("idea-status").value = idea?.status ?? (status === "given" ? "given" : "idea");
  $("idea-given").value = idea?.givenOn ?? "";
  showGivenDay();
  showMessage($("idea-error"), "");
  $("idea-dialog").showModal();
  $("idea-title").focus();
}

$("idea-for").addEventListener("change", () => {
  $("idea-someone-row").hidden = !someoneElse();
  if (someoneElse()) $("idea-someone").focus();
});
$("idea-status").addEventListener("change", showGivenDay);
$("idea-cancel").addEventListener("click", () => $("idea-dialog").close());
$("idea-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const recipient = someoneElse() ? $("idea-someone").value.trim() : $("idea-for").value;
  if (someoneElse() && !recipient) {
    showMessage($("idea-error"), "Write who the idea is for.");
    return;
  }
  const price = $("idea-price").value;
  const body = {
    recipient,
    title: $("idea-title").value,
    link: $("idea-link").value,
    price: price === "" ? null : Number(price),
    occasion: $("idea-occasion").value,
    notes: $("idea-notes").value,
    status: $("idea-status").value
  };
  if (body.status === "given") body.givenOn = $("idea-given").value || today();
  try {
    if (editing) {
      replaceIdea((await request(`/api/ideas/${encodeURIComponent(editing.id)}`, { method: "PUT", body })).idea);
    } else {
      const { idea } = await request("/api/ideas", { method: "POST", body });
      ideas = [idea, ...ideas];
      status = idea.status;
      render();
    }
    $("idea-dialog").close();
  } catch (error) {
    showMessage($("idea-error"), error.message);
  }
});

$("add").addEventListener("click", () => openIdea(null));
$("tabs").addEventListener("click", (event) => {
  const tab = event.target.closest("[data-status]");
  if (!tab) return;
  status = tab.dataset.status;
  render();
});

// ---------------------------------------------------------------- names

$("edit-name").addEventListener("click", () => {
  $("name").value = nameOf(me.person);
  showMessage($("name-error"), "");
  $("names").showModal();
  $("name").select();
});
$("names-cancel").addEventListener("click", () => $("names").close());
$("names-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    ({ people } = await request(`/api/people/${me.person}`, { method: "PUT", body: { name: $("name").value } }));
    $("names").close();
    drawName();
    render();
  } catch (error) {
    showMessage($("name-error"), error.message);
  }
});

function drawName() {
  $("edit-name").hidden = !me.person;
  if (me.person) $("edit-name").textContent = `${nameOf(me.person)} ✎`;
}

async function start() {
  try {
    const data = await request("/api/me");
    me = data.user;
    people = data.people;
  } catch (error) {
    showMessage($("page-error"), error.message);
    return;
  }
  drawName();
  if (!me.person) {
    showMessage($("page-error"), "Your certificate is not linked to one of the two people, so it has no list here.");
    return;
  }
  $("intro").hidden = false;
  $("toolbar").hidden = false;
  await load();
}

start();
