const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../content.js'), 'utf8');

class Input {
  constructor(options = {}) {
    Object.assign(this, {
      type: 'text', autocomplete: '', value: '', attributes: {}, isConnected: true
    }, options);
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  getClientRects() { return this.hidden ? [] : [{}]; }
  dispatchEvent() {}
  matches(selector) {
    return selector === '[role="searchbox" i]' && this.getAttribute('role') === 'searchbox';
  }
  closest(selector) {
    return selector === 'search, [role="search" i]' && this.inSearch ? {} : null;
  }
}

class Form {
  constructor(elements, attributes = {}) {
    this.elements = elements;
    this.attributes = attributes;
    for (const element of elements) element.form = this;
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  matches(selector) {
    return selector === '[role="search" i]' && this.getAttribute('role') === 'search';
  }
  querySelectorAll() { return this.elements.filter((element) => element.type === 'password'); }
}

function runPicker(fields, initial = null) {
  const listeners = {};
  const messages = [];
  let timer;
  let receiveMessage;
  const document = {
    activeElement: initial,
    querySelectorAll: (selector) => selector === 'input' ? fields : fields.filter((field) => field.type === 'password'),
    addEventListener: (name, listener) => { listeners[name] = listener; }
  };
  vm.runInNewContext(source, {
    document,
    location: { protocol: 'https:', host: 'example.com', hostname: 'example.com' },
    HTMLInputElement: Input,
    HTMLTextAreaElement: class {},
    HTMLFormElement: Form,
    Event,
    InputEvent: Event,
    getComputedStyle: () => ({ opacity: '1' }),
    window: { top: {}, addEventListener() {}, setTimeout: (callback) => { timer = callback; } },
    clearTimeout: () => { timer = null; },
    chrome: { runtime: {
      onMessage: { addListener(listener) { receiveMessage = listener; } },
      async sendMessage(message) { messages.push(message); return { ok: true }; }
    } },
    crypto: { randomUUID: () => 'picker-request-id' }
  });
  return {
    focus(field) {
      document.activeElement = field;
      listeners.focusin({ target: field });
    },
    input: (field) => listeners.input({ target: field }),
    submit: (form) => listeners.submit({ target: form }),
    flushTimer() { const pending = timer; timer = null; pending?.(); },
    requests: () => messages.filter(({ type }) => type === 'localVault:requestTopFramePicker'),
    capture: () => messages.find(({ type }) => type === 'localVault:queueCapture'),
    fill(credential) {
      let response;
      receiveMessage({
        type: 'localVault:fillIntoFrame', requestId: 'picker-request-id',
        credential: { site: 'example.com', ...credential }
      }, null, (result) => { response = result; });
      return response;
    }
  };
}

test('search and unrelated contact inputs do not request a picker on autofocus, focus, or typing', () => {
  const search = new Input({ type: 'search', autocomplete: 'username' });
  const plainSearch = new Input({ name: 'searchbox', autocomplete: 'username' });
  const labeledSearch = new Input({ name: 'account', labels: [{ textContent: 'Search accounts' }] });
  const searchbox = new Input({ type: 'email', attributes: { role: 'searchbox' } });
  const searchLandmark = new Input({ name: 'username', inSearch: true });
  const newsletter = new Input({ type: 'email', autocomplete: 'email' });
  const contactPhone = new Input({ type: 'tel', autocomplete: 'tel' });
  const ordinaryText = new Input({ placeholder: 'Your message' });
  const realPassword = new Input({ type: 'password' });
  new Form([labeledSearch, realPassword]);
  new Form([newsletter, contactPhone, ordinaryText]);
  const unrelated = [search, plainSearch, labeledSearch, searchbox, searchLandmark, newsletter, contactPhone, ordinaryText];
  const picker = runPicker([...unrelated, realPassword], search);
  for (const field of unrelated) {
    picker.focus(field);
    picker.input(field);
    picker.flushTimer();
  }
  assert.equal(picker.requests().length, 0);
});

test('passwords, same-form identifiers, and username-first sign-in can still open the picker', () => {
  const password = new Input({ type: 'password' });
  const email = new Input({ type: 'email' });
  const mobile = new Input({ type: 'number', name: 'mobileNumber' });
  const username = new Input({ autocomplete: 'section-account username' });
  const firstStep = new Input({ placeholder: 'Email address' });
  new Form([email, mobile, password]);
  new Form([firstStep, { type: 'submit', textContent: 'Sign in', getAttribute: () => null }]);
  const fields = [password, email, mobile, username, firstStep];
  const picker = runPicker(fields, username);
  for (const field of fields) picker.focus(field);
  picker.input(firstStep);
  picker.flushTimer();
  assert.deepEqual(picker.requests().map(({ fieldType }) => fieldType),
    ['text', 'password', 'email', 'number', 'text', 'text', 'text']);
});

test('moving from a login to search cancels the effect of a pending typing refresh', () => {
  const username = new Input({ autocomplete: 'username' });
  const search = new Input({ name: 'userSearch' });
  const picker = runPicker([username, search]);
  picker.focus(username);
  picker.input(username);
  picker.focus(search);
  picker.flushTimer();
  assert.equal(picker.requests().length, 1);
});

test('search text is not captured as the username when the login form is submitted', () => {
  const search = new Input({ name: 'searchEmail', value: 'query' });
  const username = new Input({ value: 'saved-user' });
  const password = new Input({ type: 'password', value: 'test-password' });
  const form = new Form([search, username, password]);
  const picker = runPicker([search, username, password]);
  picker.submit(form);
  assert.equal(picker.capture()?.username, 'saved-user');
});

test('routed autofill acknowledges successful fills without mounting a picker in the child frame', () => {
  const password = new Input({ type: 'password' });
  const passwordStep = runPicker([password], password);
  const passwordResult = passwordStep.fill({ password: 'saved-password' });
  assert.equal(passwordResult.ok, true);
  assert.equal(passwordResult.filled, 'password');
  assert.equal(password.value, 'saved-password');

  const username = new Input({ autocomplete: 'username' });
  const usernameStep = runPicker([username], username);
  assert.equal(usernameStep.fill({ password: 'saved-password' }).reason, 'no-suitable-fields');
  assert.equal(usernameStep.fill({ username: 'saved-user' }).filled, 'username');
  assert.equal(username.value, 'saved-user');
});
