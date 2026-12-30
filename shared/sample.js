// The sample business: made-up records that show how the app works. They are always marked as
// samples, so that nobody takes them for real sales.

/** The seller of every sample document. The PAN inside this GSTIN is invented. */
export const SAMPLE_GSTIN = '27ZZSFS0001Q1ZQ';

/** The start of the written reason on every sample rate. It is part of the permanent rate record. */
export const SAMPLE_REASON = 'Sample data only: this rate has not been checked';

/** Printed on every document of the sample business, on screen and on paper. */
export const SAMPLE_MARK = 'Sample record, not a real document';

export const isSampleSupplier = (supplier) => supplier?.gstin === SAMPLE_GSTIN;
