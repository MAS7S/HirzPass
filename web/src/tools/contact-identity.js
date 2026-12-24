const firstNames = ['Amber', 'Cedar', 'Coral', 'Frost', 'Jade', 'Lunar', 'Mist', 'Olive', 'River', 'Sage', 'Solar', 'Swift'];
const lastNames = ['Brook', 'Cloud', 'Crest', 'Field', 'Grove', 'Harbor', 'Leaf', 'Orbit', 'Peak', 'Spark', 'Stone', 'Trail'];

// ISO 3166-1 region codes. Store English names to retain compatibility with text entries.
const countryCodes = `
AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE
BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD
CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM
DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF
GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU
ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN
KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME
MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA
NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM
PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI
SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK
TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI
VN VU WF WS YE YT ZA ZM ZW
`.trim().split(/\s+/);

export function contactCountryOptions(locale, savedCountry) {
  const storedNames = new Intl.DisplayNames('en', { type: 'region' });
  const names = new Intl.DisplayNames(locale, { type: 'region' });
  const collator = new Intl.Collator(locale);
  const options = countryCodes.map(code => [storedNames.of(code), names.of(code)]);
  if (savedCountry && !options.some(([value]) => value === savedCountry)) {
    options.push([savedCountry, savedCountry]);
  }
  return options.sort((a, b) => collator.compare(a[1], b[1]));
}

export function generateContactIdentity(randomBytes = crypto.getRandomValues(new Uint8Array(8))) {
  const fullName = firstNames[randomBytes[0] % firstNames.length] + ' ' + lastNames[randomBytes[1] % lastNames.length];
  const suffix = Array.from(randomBytes.subarray(2, 6), byte => byte.toString(16).padStart(2, '0')).join('');
  // The reserved .invalid domain can never receive mail.
  const email = fullName.toLowerCase().replace(' ', '.') + '.' + suffix + '@example.invalid';
  return {
    fullName,
    email,
    // NANP 555-0100 through 555-0199 are reserved for fictitious numbers.
    phone: '+1 202-555-01' + String(randomBytes[6] % 100).padStart(2, '0'),
    street: (100 + randomBytes[7]) + ' Example Avenue',
    unit: 'Unit ' + (1 + randomBytes[6] % 30),
    city: 'Example City',
    region: 'DC',
    postal: '00000',
    country: 'United States',
  };
}
