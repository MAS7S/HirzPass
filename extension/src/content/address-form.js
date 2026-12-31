// The email and the phone number of an address are no login. As in PersonalFields.kt of the Android app: change both, and
// tests/fixtures/address-forms.json.

const HINTS = [
  ['first', ['given-name']], ['last', ['family-name']], ['name', ['name']], ['postal', ['postal-code']],
  ['city', ['address-level2']], ['street', ['street-address', 'address-line1']],
];
// The name of the form can be in front of a field, so a street comes last.
const WORDS = [
  ['first', / (?:first ?name|given name|fname) |الاسم ال[أا]ول/],
  ['last', / (?:last ?name|family name|surname|lname) |الاسم ال[أا]خير|اسم العائلة/],
  ['name', / full ?name |الاسم (?:ال|ب)?(?:كامل|الكامل)|اسم المستلم/],
  ['postal', / (?:zip|zipcode|postal|postcode) |الرمز البريدي|رمز بريدي/],
  ['city', / (?:city|town) |المدينة/],
  ['street', / (?:address1?|street) |العنوان|الشارع/],
];
const ONLY_A_NAME = /^ (?:(?:your )?name|الاسم|اسمك?) $/;
const ACCOUNT = /email| e mail|user ?name| user id | phone| mobile| account| nickname|البريد |بريدك|بريد [إا]لكتروني|المستخدم|[إا]يميل|هاتف|جوال/;
const LOGIN = /user ?name| user ?id | login |اسم المستخدم|password|passwd|passcode|كلمة (?:المرور|السر)|verification| otp | one time |رمز (?:ال)?تحقق/;
const LOGIN_TOKENS = ['username', 'one-time-code', 'current-password', 'new-password'];
const EMAIL = /email| e mail|البريد |بريد [إا]لكتروني|[إا]يميل/;

/** firstName, first_name and "First name" are the same. */
function words(text) {
  return ` ${text.slice(0, 200).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()} `;
}

function tokens(input) {
  return (input.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/);
}

function labels(input) {
  return [input.name, input.id, input.placeholder, input.getAttribute('aria-label'),
    ...Array.from(input.labels || [], label => label.textContent)].filter(Boolean).map(words);
}

function addressPart(input) {
  if (!['text', 'tel', 'number'].includes(input.type || 'text')) return null;
  const said = tokens(input);
  const hinted = HINTS.find(([, names]) => names.some(name => said.includes(name)));
  if (hinted) return hinted[0];
  const texts = labels(input);
  if (texts.some(text => ACCOUNT.test(text))) return null;
  const named = WORDS.find(([, pattern]) => texts.some(text => pattern.test(text)));
  return named?.[0] ?? (texts.some(text => ONLY_A_NAME.test(text)) ? 'name' : null);
}

/**
 * Whether one of [inputs] belongs to a login: a password or a code, also a hidden one that comes in the next step, a field that the
 * website itself calls a username, or two emails, such as a login above a newsletter.
 */
export function hasLoginSign(inputs, shown) {
  const asked = inputs.filter(input => ['text', 'email', 'tel', 'number', 'password'].includes(input.type || 'text'));
  return asked.some(input => input.type === 'password' || tokens(input).some(token => LOGIN_TOKENS.includes(token)) ||
      labels(input).some(text => LOGIN.test(text))) ||
    shown.filter(input => input.type === 'email' || labels(input).some(text => EMAIL.test(text))).length > 1;
}

/** A street or a city, and one more part. Names are not enough: a new account often asks for them before its password. */
export function isAddress(shown) {
  const parts = new Set(shown.map(addressPart).filter(Boolean));
  return parts.size > 1 && (parts.has('street') || parts.has('city'));
}
