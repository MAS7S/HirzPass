const groupLength = 4;
// The original recovery codes are 64 hexadecimal digits. New codes have 24 characters.
const maximumLength = 64;

const symbols = value => value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, maximumLength);

// Groups a typed code and keeps the caret after the same character.
export function formatRecoveryCode(value, caret = value.length) {
  const before = symbols(value.slice(0, caret)).length;
  return {
    value: symbols(value).match(new RegExp(`.{1,${groupLength}}`, 'g'))?.join('-') ?? '',
    caret: before + Math.max(0, Math.ceil(before / groupLength) - 1),
  };
}

export function bindRecoveryInput(input) {
  const format = event => {
    // Rewriting text during composition makes some mobile keyboards repeat characters.
    if (event.isComposing) return;
    const next = formatRecoveryCode(input.value, input.selectionStart ?? undefined);
    if (next.value === input.value) return;
    input.value = next.value;
    input.setSelectionRange(next.caret, next.caret);
  };
  input.addEventListener('input', format);
  input.addEventListener('compositionend', format);
}
