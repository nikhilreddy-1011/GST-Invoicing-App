export const PAGE_SIZE = 25;

/** Turn typed text into a LIKE pattern in which % and _ have no special meaning. */
export const likePattern = (text) => `%${text.replaceAll(/[\\%_]/g, '\\$&')}%`;

/** Collects WHERE conditions together with their named parameters. */
export class Filter {
  conditions = ['1 = 1'];
  params = {};

  add(condition, params = {}) {
    this.conditions.push(condition);
    Object.assign(this.params, params);
  }

  get where() {
    return `WHERE ${this.conditions.join(' AND ')}`;
  }
}
