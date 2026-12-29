/**
 * The public Play Developer Reporting REST API does not expose a
 * conversionRateMetricSet endpoint. Never overwrite saved conversion metrics
 * with guessed/zero-valued data. Re-enable only with a verified source.
 * See https://developers.google.com/play/developer/reporting/reference/rest
 */
function main() {
    throw new Error('HELD: no verified conversion-rate API source configured; existing CMS metrics preserved');
}

if (require.main === module) {
    try { main(); }
    catch (err) { console.error(err.message); process.exitCode = 1; }
}

module.exports = { main };
