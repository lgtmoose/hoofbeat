// The only script on Hoofbeat's pages. It asks the browser for a passkey, and sends it with a form.
const form = document.querySelector("form[data-passkey]");
const Passkey = window.PublicKeyCredential;
const WORDS = {
  InvalidStateError: "This device already has a passkey for you.",
  NotAllowedError: "No passkey was used. Try again.",
};

async function use() {
  const body = new URLSearchParams({ action: "passkey", ask: "1" });
  const answer = await fetch(form.getAttribute("action"), { method: "POST", body });
  const asked = await answer.json();
  const found = asked.user
    ? navigator.credentials.create({ publicKey: Passkey.parseCreationOptionsFromJSON(asked) })
    : navigator.credentials.get({ publicKey: Passkey.parseRequestOptionsFromJSON(asked) });
  form.elements.passkey.value = JSON.stringify(await found);
  form.submit();
}

if (form && Passkey?.parseCreationOptionsFromJSON && location.origin === form.dataset.passkey) {
  form.parentElement.hidden = false;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    // A second click would end the challenge of the first.
    const button = form.querySelector("button");
    button.disabled = true;
    const say = ({ name }) => {
      form.nextElementSibling.className = "bad";
      form.nextElementSibling.textContent = WORDS[name] ?? "This didn't work. Load the page again.";
    };
    use()
      .catch(say)
      .finally(() => (button.disabled = false));
  });
}
