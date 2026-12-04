export class VaultUiError extends Error {
  constructor(key) {
    super(key);
    this.key = key;
  }
}
