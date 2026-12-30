// GST rates that were read in the official notification text. An HSN or SAC code that is not here,
// or a rate that does not match an entry, is NOT treated as verified: the user must confirm it
// with a written reason. Change CATALOGUE_VERSION whenever an entry changes, and never edit what
// an old id means: saved documents keep the id and version they were made with.
import { goodsCategory } from './support.js';

export const CATALOGUE_VERSION = '2026-12-30';

const GST_2 = '2025-09-22';
const RATE_9 = 'Notification 9/2025-Central Tax (Rate)';
const RATE_10 = 'Notification 10/2025-Central Tax (Rate), exemption';
const RATE_14 = 'Notification 14/2025-Central Tax (Rate)';
const SALE_VALUE_LIMIT = 2500_00;

const exempt = (id, hsn, condition, source = RATE_10) => ({ id, hsn, rateBp: 0, supplyClass: 'exempt', condition, source, from: GST_2 });
const taxed = (id, hsn, rateBp, condition, source = RATE_9, extra = {}) => ({ id, hsn, rateBp, supplyClass: '', condition, source, from: GST_2, ...extra });

const APPAREL = { units: ['NOS', 'PCS'], per: 'piece' };
const FOOTWEAR = { units: ['PRS'], per: 'pair' };
const FOOTWEAR_CODES = ['6401', '6402', '6403', '6404', '6405'];

export const CATALOGUE = [
  exempt('milk', ['0401'], 'Fresh, pasteurised or UHT milk and cream, not concentrated or sweetened'),
  exempt('paneer', ['0406'], 'Chena or paneer'),
  taxed('cheese', ['0406'], 500, 'Cheese, other than chena or paneer'),
  exempt('salt', ['2501'], 'Salt'),
  exempt('cereals-loose', ['1001', '1002', '1003', '1004', '1005', '1006', '1007', '1008'], 'Cereals that are not pre-packaged and labelled'),
  exempt('paper-for-notebooks', ['4802'], 'Uncoated paper used for exercise books and notebooks'),
  taxed('paper', ['4802'], 1800, 'Uncoated writing and printing paper, not for exercise books or notebooks'),
  taxed('cartons', ['4819'], 500, 'Cartons, boxes and cases of paper or paperboard'),
  taxed('paper-packing-other', ['4819'], 1800, 'Paper goods of heading 4819 other than cartons, boxes and cases', RATE_9, { except: ['481910', '481920'] }),
  exempt('notebooks', ['4820'], 'Exercise books, graph books, laboratory notebooks and notebooks'),
  taxed('stationery', ['4820'], 1800, 'Registers, account books, diaries, pads, folders and similar, not notebooks'),
  exempt('books', ['4901'], 'Printed books, including Braille books'),
  exempt('newspapers', ['4902'], 'Newspapers, journals and periodicals'),
  exempt('childrens-books', ['4903'], "Children's picture, drawing or colouring books"),
  exempt('pencils', ['9608', '9609'], 'Pencils, crayons, pastels and chalks (not pens)'),
  taxed('apparel-low', ['61', '62'], 500, 'Clothing with a sale value of Rs 2,500 or less per piece', RATE_9, { ...APPAREL, atMost: SALE_VALUE_LIMIT }),
  taxed('apparel-high', ['61', '62'], 1800, 'Clothing with a sale value above Rs 2,500 per piece', RATE_9, { ...APPAREL, above: SALE_VALUE_LIMIT }),
  taxed('made-up-low', ['63'], 500, 'Made-up textile articles of Rs 2,500 or less per piece', RATE_9, {
    ...APPAREL,
    atMost: SALE_VALUE_LIMIT,
    except: ['630532', '630533', '6309'],
  }),
  taxed('made-up-high', ['63'], 1800, 'Made-up textile articles above Rs 2,500 per piece', RATE_9, { ...APPAREL, above: SALE_VALUE_LIMIT, except: ['6309'] }),
  taxed('footwear-low', FOOTWEAR_CODES, 500, 'Footwear with a sale value of Rs 2,500 or less per pair', RATE_9, { ...FOOTWEAR, atMost: SALE_VALUE_LIMIT }),
  taxed('footwear-high', FOOTWEAR_CODES, 1800, 'Footwear with a sale value above Rs 2,500 per pair', RATE_9, { ...FOOTWEAR, above: SALE_VALUE_LIMIT }),
  taxed('footwear-parts', ['6406'], 1800, 'Parts of footwear'),
  taxed('fly-ash', ['6815'], 1200, 'Fly ash bricks, aggregates and blocks', RATE_14),
  taxed('stone-articles', ['6815'], 1800, 'Stone and mineral articles of heading 6815, not fly ash bricks or blocks'),
  taxed('building-bricks', ['69010010', '69041000', '69051000'], 1200, 'Bricks of fossil meals, building bricks and roofing tiles', RATE_14),
  taxed('ceramic-other', ['6901', '6904', '6905'], 1800, 'Ceramic goods of this heading other than building bricks and roofing tiles', RATE_9, {
    except: ['69010010', '69041000', '69051000'],
  }),
];

const codeMatches = (rule, hsnSac) =>
  rule.hsn.some((prefix) => hsnSac.startsWith(prefix)) && !(rule.except ?? []).some((prefix) => hsnSac.startsWith(prefix));

/** The sale value of one piece or pair, after discounts and before tax, in paise. */
export const unitSaleValue = ({ taxable, qtyMilli }) => (qtyMilli > 0 ? (taxable * 1000) / qtyMilli : NaN);

/** Entries that could apply to a code on a date, whatever the price. Used to guide the user. */
export const rulesForCode = (hsnSac, date) => CATALOGUE.filter((rule) => date >= rule.from && codeMatches(rule, hsnSac));

/**
 * What the app knows about the rate on a line. `status` is 'unsupported', 'verified' or
 * 'unverified'. `line` is a calculated line, so that its taxable value is known.
 */
export function assessLine(line, date) {
  const category = goodsCategory(line);
  if (category) return { status: 'unsupported', category, rule: null, hint: '' };
  let hint = '';
  for (const rule of rulesForCode(line.hsnSac ?? '', date)) {
    if (rule.rateBp !== line.rateBp) continue;
    if (rule.rateBp === 0 && line.supplyClass !== rule.supplyClass) continue;
    if (rule.units && !rule.units.includes(line.unit)) {
      hint = `To verify this rate, the unit must be ${rule.units.join(' or ')}, so that the price per ${rule.per} is known.`;
      continue;
    }
    if (rule.atMost !== undefined && !(unitSaleValue(line) <= rule.atMost)) continue;
    if (rule.above !== undefined && !(unitSaleValue(line) > rule.above)) continue;
    return { status: 'verified', category: '', rule, hint: '' };
  }
  return { status: 'unverified', category: '', rule: null, hint };
}
