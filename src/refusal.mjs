// The converter's refusal: an input it will not convert, with a code a test or a caller can match.

export class ConvertRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ConvertRefusal';
    this.code = code;
  }
}

export const refuse = (code, message) => {
  throw new ConvertRefusal(code, message);
};
