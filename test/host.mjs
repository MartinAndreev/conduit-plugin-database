// Stands for `@conduit/plugin` in the tests of the parts of the panel that need no components.
export const stored = new Map();

export const host = {
  storage: {
    get: async (key) => JSON.parse(stored.get(key) ?? "null"),
    async set(key, value) {
      const text = JSON.stringify(value);
      if (Buffer.byteLength(text) > 256 * 1024) throw new Error("The value is too big");
      if (value === null) stored.delete(key);
      else stored.set(key, text);
    },
  },
};
