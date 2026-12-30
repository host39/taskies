// Serialized into a browser page only after checking its exact origin.
export const login = (credentials) => {
  const username = document.querySelector("#username-textfield");
  const password = document.querySelector("#password-textfield");
  const button = document.querySelector("#sign-in-button");
  if (!username || !password || !button || button.disabled) return false;
  const set = (field, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };
  if (username.value !== credentials.username || password.value !== credentials.password) {
    set(username, credentials.username);
    set(password, credentials.password);
    return false;
  }
  button.click();
  return true;
};
