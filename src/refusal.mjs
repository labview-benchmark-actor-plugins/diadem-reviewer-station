// The converter's refusal: an input it will not convert, with a code a test or a caller can match, and optional
// `fields` a caller can match too (such as `lockHeld` on `busy`, #116).

export class ConvertRefusal extends Error {
  constructor(code, message, fields = {}) {
    super(message);
    this.name = 'ConvertRefusal';
    this.code = code;
    Object.assign(this, fields);
  }
}

export const refuse = (code, message, fields) => {
  throw new ConvertRefusal(code, message, fields);
};
