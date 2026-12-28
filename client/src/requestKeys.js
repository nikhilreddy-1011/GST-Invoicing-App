// The request key of a form that creates something. It is remembered until the server confirms,
// so that entering the same thing again after a lost connection, even after closing the dialog
// or reloading the page, cannot create it twice.
import { requestKey } from './api.js';

const memory = new Map();
const read = (name) => {
  try {
    return JSON.parse(sessionStorage.getItem(name)) ?? {};
  } catch {
    return memory.get(name) ?? {};
  }
};
const write = (name, value) => {
  memory.set(name, value);
  try {
    sessionStorage.setItem(name, JSON.stringify(value));
  } catch {
    // Kept in memory only.
  }
};

/** `scope` names the form, such as "payment:12". Returns a function that sends with the right key. */
export function keyedSender(scope) {
  const name = `request-key:${scope}`;
  let own = requestKey();
  return async (payload, send) => {
    const text = JSON.stringify(payload);
    own = read(name)[text] ?? own;
    write(name, { ...read(name), [text]: own });
    try {
      const result = await send(own);
      write(name, {});
      own = requestKey();
      return result;
    } catch (error) {
      // Refused because of what is saved already. After looking, a new attempt is a new request.
      if (error.status === 409) {
        const { [text]: _refused, ...rest } = read(name);
        write(name, rest);
        own = requestKey();
      }
      throw error;
    }
  };
}
