// GST rates that were read in the official notification text. An HSN or SAC code that is not here,
// or a rate that does not match an entry, is NOT treated as known: the user must confirm it with a
// written reason. An entry is a suggestion and no guarantee: it is right only for goods or services
// that fit its description. Change CATALOGUE_VERSION whenever an entry changes, and never edit what
// an old id means: saved documents keep the id and version they were made with.
import { goodsCategory } from './support.js';

export const CATALOGUE_VERSION = '2026-12-31';
/** The day the entries were last compared with the notifications. */
export const CATALOGUE_CHECKED = '2026-12-30';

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

// Services. The codes and names are from the scheme of classification of services, the annexure to
// Notification 11/2017-Central Tax (Rate), and the rates from its table. Compared on
// CATALOGUE_CHECKED with the amendments up to Notification 6/2026 (from 1 November 2026), which
// changes hotels, restaurants, catering, passenger transport, vehicle rental and delivery only.
const RATE_11 = 'Notification 11/2017-Central Tax (Rate)';
const AMENDED = 'as amended by 15/2025';
const LEGAL = `${RATE_11}, serial 20`;
const PROFESSIONAL = `${RATE_11}, serial 21(ii), ${AMENDED}`;
const SUPPORT = `${RATE_11}, serial 23, other support services`;
const REPAIR = `${RATE_11}, serial 25, other maintenance, repair and installation services`;
const CARE = `${RATE_11}, serial 35(i), ${AMENDED}`;
const OTHER = `${RATE_11}, serial 35(ii), ${AMENDED}`;

/** `words` are what people type when they look for a code. They are not part of the official name. */
const service = (sac, name, rateBp, source, words = '', condition = '') => ({
  id: `sac-${sac}`,
  hsn: [sac],
  rateBp,
  supplyClass: '',
  condition: condition ? `${name}. ${condition}` : name,
  source,
  from: GST_2,
  service: true,
  name,
  words,
});
const at18 = (source, entries) => entries.map(([sac, name, words, condition]) => service(sac, name, 1800, source, words, condition));
const NO_CREDIT = 'This rate is compulsory, and you may not take input tax credit for the service';

export const SERVICES = [
  ...at18(LEGAL, [
    ['998221', 'Financial auditing services', 'audit ca'],
    ['998222', 'Accounting and bookkeeping services', 'accountant books tally'],
    ['998223', 'Payroll services', 'salary'],
    ['998231', 'Corporate tax consulting and preparation services', 'gst return income tax filing'],
    ['998232', 'Individual tax preparation and planning services', 'itr income tax filing'],
  ]),
  ...at18(PROFESSIONAL, [
    ['998311', 'Management consulting and management services', 'consultant advisory hr strategy marketing operations'],
    ['998312', 'Business consulting services including public relations services', 'consultant pr'],
    ['998313', 'Information technology consulting and support services', 'it support computer amc helpdesk'],
    ['998314', 'Information technology design and development services', 'software website web app mobile developer programming'],
    ['998315', 'Hosting and information technology infrastructure provisioning services', 'web hosting cloud server domain'],
    ['998316', 'Information technology infrastructure and network management services', 'network administration'],
    ['998319', 'Other information technology services', 'it data'],
    ['998321', 'Architectural advisory services', 'architect'],
    ['998322', 'Architectural services for residential building projects', 'architect house plan'],
    ['998331', 'Engineering advisory services', 'engineer', 'Not for setting up solar, wind, bio-gas or waste-to-energy plants'],
    ['998361', 'Advertising services', 'marketing digital social media agency seo'],
    ['998365', 'Sale of internet advertising space', 'online ads banner'],
    ['998366', 'Sale of other advertising space or time', 'hoarding billboard radio', 'Not space in print media, and not on commission'],
    ['998371', 'Market research services', 'survey'],
    ['998381', 'Portrait photography services', 'photographer studio'],
    ['998382', 'Advertising and related photography services', 'photographer product shoot'],
    ['998383', 'Event photography and event videography services', 'photographer wedding video'],
    ['998386', 'Photographic and videographic processing services', 'photo printing editing'],
    ['998391', 'Specialty design services', 'interior designer fashion graphic logo'],
    ['998399', 'Other professional, technical and business services', 'freelance', 'Use it only when no other code describes the service'],
  ]),
  service('998363', 'Sale of advertising space in print media', 500, `${RATE_11}, serial 21(i)`, 'newspaper magazine ad', 'Not on commission'),
  ...at18(SUPPORT, [
    ['998511', 'Executive or retained personnel search services', 'recruitment headhunter'],
    ['998512', 'Permanent placement services', 'recruitment hiring job consultancy'],
    ['998513', 'Contract staffing services', 'manpower labour'],
    ['998514', 'Temporary staffing services', 'manpower labour'],
    ['998531', 'Disinfecting and exterminating services', 'pest control termite', 'Not supplied through an e-commerce operator'],
    ['998532', 'Window cleaning services', '', 'Not supplied through an e-commerce operator'],
    ['998533', 'General cleaning services', 'housekeeping office cleaning', 'Not supplied through an e-commerce operator'],
    ['998593', 'Telephone-based support services', 'call centre telemarketing'],
    ['998594', 'Combined office administrative services', 'back office'],
    ['998595', 'Specialised office support services', 'photocopy xerox typing document mailing data entry'],
    ['998596', 'Events, exhibitions, conventions and trade shows organisation and assistance services', 'event management planner wedding'],
    ['998597', 'Landscape care and maintenance services', 'gardening garden'],
  ]),
  ...at18(REPAIR, [
    ['998712', 'Maintenance and repair services of office and accounting machinery', 'photocopier'],
    ['998713', 'Maintenance and repair services of computers and peripheral equipment', 'laptop printer servicing amc'],
    ['998714', 'Maintenance and repair services of transport machinery and equipment', 'car bike vehicle garage servicing', 'Not aircraft, ships or vessels'],
    ['998715', 'Repair services of electrical household appliances', 'ac fridge washing machine tv', 'Not supplied through an e-commerce operator'],
    ['998716', 'Maintenance and repair services of telecommunication equipment and apparatus', 'mobile phone'],
    ['998717', 'Maintenance and repair services of commercial and industrial machinery', 'factory machine'],
    ['998719', 'Maintenance and repair services of other machinery and equipment', 'amc generator'],
    ['998721', 'Repair services of footwear and leather goods', 'shoe bag cobbler'],
    ['998722', 'Repair services of watches, clocks and jewellery', ''],
    ['998723', 'Repair services of garments and household textiles', 'alteration darning'],
    ['998724', 'Repair services of furniture', 'sofa carpenter', 'Not supplied through an e-commerce operator'],
    ['998725', 'Repair services of bicycles', 'cycle'],
    ['998729', 'Maintenance and repair services of other goods', '', 'Use it only when no other code describes the service'],
    ['998733', 'Installation services of office and accounting machinery and computers', 'setup'],
    ['998734', 'Installation services of radio, television and communications equipment', 'cctv dish network cabling'],
    ['998736', 'Installation services of electrical machinery and apparatus', 'electrician ac fitting', 'Not solar, wind or other renewable energy plants, and not supplied through an e-commerce operator'],
  ]),
  ...at18(`${RATE_11}, serial 12(ii), ${AMENDED}`, [['996812', 'Courier services', 'parcel']]),
  ...at18(`${RATE_11}, serial 30`, [['999293', 'Commercial training and coaching services', 'coaching classes tuition institute course', 'Not teaching that is exempt, such as by a school or for a recognised qualification']]),
  service('999721', 'Hairdressing and barber services', 500, CARE, 'salon haircut parlour', NO_CREDIT),
  service('999723', 'Physical well-being services including health club and fitness centre', 500, CARE, 'gym yoga spa', NO_CREDIT),
  service('999729', 'Other beauty treatment services', 500, CARE, 'beauty parlour makeup bridal facial', NO_CREDIT),
  ...at18(OTHER, [
    ['999712', 'Dry-cleaning services', 'laundry'],
    ['999713', 'Other textile cleaning services', 'laundry washing'],
    ['999714', 'Pressing services', 'ironing'],
    ['999719', 'Other washing, cleaning and dyeing services', 'laundry'],
  ]),
];

/**
 * Codes that people look for, but whose tax depends on facts the app does not know. The search names
 * the code and says why, and suggests no rate. The rate always needs the user's written reason.
 */
const ask = (sac, name, words, why) => ({ id: `ask-${sac}`, hsn: [sac], name, words, why, service: true });
export const ASK_FIRST = [
  ask('998211', 'Legal services concerning criminal law', 'advocate lawyer', 'Services of an advocate can be exempt or under reverse charge.'),
  ask('998212', 'Legal services concerning other fields of law', 'advocate lawyer', 'Services of an advocate can be exempt or under reverse charge.'),
  ask('998525', 'Guard services', 'security guard watchman', 'Reverse charge can apply when the supplier is not a company.'),
  ask('998555', 'Tour operator services', 'travel agent package holiday', 'The rate depends on how the tour is priced and on input tax credit.'),
  ask('996331', 'Services by restaurants, cafes and similar eating facilities', 'food hotel takeaway canteen', 'The rate depends on the premises and on input tax credit.'),
  ask('996334', 'Catering services at events', 'food wedding caterer', 'The rate depends on the premises and on input tax credit.'),
  ask('996511', 'Road transport services of goods', 'truck transporter gta lorry freight tempo', 'The rate depends on whether you issue a consignment note, on your choice of rate and on who pays the tax.'),
  ask('996601', 'Rental services of road vehicles with or without operator', 'car bus taxi hire', 'The rate depends on the vehicle, the fuel and input tax credit.'),
  ask('996729', 'Other storage and warehousing services', 'godown', 'Storage of farm produce can be exempt.'),
  ask('997314', 'Leasing or rental of office machinery and equipment', 'rent', 'Some rentals are taxed like a sale of the same goods.'),
  ask('997315', 'Leasing or rental of computers', 'laptop rent', 'Some rentals are taxed like a sale of the same goods.'),
  ask('998822', 'Wearing apparel manufacturing services on goods of others', 'tailor tailoring stitching job work boutique', 'Tailoring and other job work have different rates.'),
  ask('998912', 'Printing and reproduction services', 'printing press visiting card flex banner', 'A printed article can count as goods or as a service.'),
  ask('999294', 'Other education and training services', 'training skill course', 'Some education is exempt.'),
  ask('999722', 'Cosmetic treatment, manicuring and pedicuring services', 'beauty parlour skin', 'Cosmetic surgery and beauty care are taxed differently.'),
];

/** What people type when they look for goods. The entries above keep the wording of the notification. */
const GOODS_WORDS = {
  milk: 'dairy',
  'cereals-loose': 'rice wheat maize bajra jowar',
  cartons: 'packaging corrugated',
  notebooks: 'copy',
  stationery: 'diary file folder register',
  'apparel-low': 'shirt trouser jeans dress jacket garments apparel readymade',
  'apparel-high': 'shirt trouser jeans dress jacket suit garments apparel readymade',
  'made-up-low': 'bedsheet towel curtain blanket',
  'made-up-high': 'bedsheet towel curtain blanket',
  'footwear-low': 'shoes sandals slippers chappal boots',
  'footwear-high': 'shoes sandals slippers chappal boots',
  'building-bricks': 'clay roof tiles',
};

const codeMatches = (rule, hsnSac) =>
  rule.hsn.some((prefix) => hsnSac.startsWith(prefix)) && !(rule.except ?? []).some((prefix) => hsnSac.startsWith(prefix));

/** The sale value of one piece or pair, after discounts and before tax, in paise. */
export const unitSaleValue = ({ taxable, qtyMilli }) => (qtyMilli > 0 ? (taxable * 1000) / qtyMilli : NaN);

/** Entries that could apply to a code on a date, whatever the price. Used to guide the user. */
const ALL_RULES = [...CATALOGUE, ...SERVICES];
export const rulesForCode = (hsnSac, date) => ALL_RULES.filter((rule) => date >= rule.from && codeMatches(rule, hsnSac));

/**
 * What the app knows about the rate on a line. `status` is 'unsupported', 'verified' or
 * 'unverified'. `line` is a calculated line, so that its taxable value is known.
 */
export function assessLine(line, date) {
  const category = goodsCategory(line);
  if (category) return { status: 'unsupported', category, rule: null, hint: '' };
  // Known services are listed with six digits, because one heading can hold several rates.
  let hint = /^99\d{2}$/.test(line.hsnSac ?? '') ? 'Enter the 6-digit SAC code, so that it can be looked up.' : '';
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
  const known = ASK_FIRST.find((entry) => entry.hsn[0] === line.hsnSac);
  return { status: 'unverified', category: '', rule: null, hint: known?.why ?? hint };
}

/** What a search result puts into an item. Only a complete code is filled in. */
const toSuggestion = (entry) => ({
  id: entry.id,
  code: entry.hsn.length === 1 && /^(\d{4}|\d{6}|\d{8})$/.test(entry.hsn[0]) ? entry.hsn[0] : '',
  codes: entry.hsn,
  kind: entry.service ? 'service' : 'goods',
  name: entry.name ?? entry.condition,
  detail: entry.why ? `${entry.why} Ask your accountant for the rate.` : entry.condition,
  rateBp: entry.rateBp ?? null,
  supplyClass: entry.supplyClass ?? '',
  source: entry.source ?? '',
});

const MAX_RESULTS = 8;
/** Find codes by a word or by the first digits. Every word typed must match the start of a word. */
export function searchCatalogue(text, kind = '') {
  const wanted = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  if (!wanted.join('') || wanted.join('').length < 2) return [];
  const score = (entry) => {
    const name = ` ${(entry.name ?? entry.condition).toLowerCase()}`.replaceAll(/[^a-z0-9]+/g, ' ');
    const words = ` ${(entry.words ?? GOODS_WORDS[entry.id] ?? '').toLowerCase()}`;
    let total = 0;
    for (const word of wanted) {
      if (/^\d+$/.test(word)) {
        if (!entry.hsn.some((code) => code.startsWith(word) || word.startsWith(code))) return 0;
        total += 3;
      } else if (name.includes(` ${word}`)) total += 2;
      else if (words.includes(` ${word}`)) total += 1;
      else return 0;
    }
    return total;
  };
  return [...ALL_RULES, ...ASK_FIRST]
    .filter((entry) => !kind || (entry.service ? 'service' : 'goods') === kind)
    .map((entry) => ({ entry, score: score(entry) }))
    .filter((each) => each.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_RESULTS)
    .map(({ entry }) => toSuggestion(entry));
}
