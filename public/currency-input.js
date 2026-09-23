/*
    <currency-input locale="de-AT" currency="EUR" v-model="price" />
*/

const parseRepresentationValue = (representationValue, locale = "en-US") =>
{
    // Determine the decimal separator of the used
    const numberFormat = new Intl.NumberFormat(locale);
    const parts = numberFormat.formatToParts(1.1);
    const decimalPart = parts.find(part => part.type === 'decimal');
    let decimalSeparator = decimalPart ? decimalPart.value : '.';

    representationValue = String(representationValue ?? "").trim();

    // accept "12.50" in locales using "," as decimal separator: a single dot followed by
    // one or two digits can't be a thousands separator ("1.234" still means 1234)
    if(decimalSeparator !== "." && !representationValue.includes(decimalSeparator) && /^[^.]*\.\d{1,2}\D*$/.test(representationValue))
        decimalSeparator = ".";

    // Escape the decimal separator for use in regex (in case it's a special char like '.')
    const escapedSeparator = decimalSeparator.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // Create regex to match everything except digits, minus symbol and the decimal separator
    const regex = new RegExp(`[^0-9${escapedSeparator}\\-]`, 'g');

    // Return parsed float value as string, or null if there is no number at all (e.g. empty field)
    const parsed = representationValue.replace(regex, '').split(decimalSeparator).join(".");
    return parsed === "" || isNaN(parseFloat(parsed)) ? null : String(parseFloat(parsed));
};

const formatModelValue = (modelValue, locale = "en-US", currency = "USD") =>
{
    // Mongo-style Decimal128 handling
    if(modelValue?.$numberDecimal !== undefined)
        modelValue = modelValue.$numberDecimal;

    // show an empty field instead of "NaN" for missing values
    if(modelValue === null || modelValue === undefined || modelValue === "" || isNaN(parseFloat(modelValue)))
        return "";

    // Format model value in desired currency representation; fall back to a plain
    // number if the currency code is invalid or incomplete (e.g. while it is being typed)
    try
    {
        return new Intl.NumberFormat(locale, { style: "currency", currency }).format(parseFloat(modelValue));
    }
    catch(x)
    {
        return new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(parseFloat(modelValue));
    }
};

const CurrencyInput = (
{
    template: `
        <span>
            <input type="text" v-model="representationValue" @change="onRepresentationUpdated" style="text-align: right" :disabled="disabled" />
        </span>
    `,

    props:
    {
        locale: {
            type: String,
            required: true,
            default: "en-US"
        },
        currency: {
            type: String,
            required: true,
            default: "USD"
        },
        modelValue: {
            //type: Object,
            required: true
        },
        disabled: {
            required: false,
            default: false
        }
    },

    data()
    {
        return {
            representationValue: ""
        };
    },

    mounted()
    {
        this.reformat();
    },

    watch:
    {
        // keep the field in sync with changes from outside (e.g. model replaced, currency changed)
        modelValue: "reformat",
        currency: "reformat",
        locale: "reformat"
    },

    methods:
    {
        reformat()
        {
            this.representationValue = formatModelValue(this.modelValue, this.locale, this.currency);
        },

        onRepresentationUpdated()
        {
            const parsed = parseRepresentationValue(this.representationValue, this.locale);
            this.representationValue = formatModelValue(parsed, this.locale, this.currency);

            this.$emit("update:modelValue", parsed);
            this.$emit("change", parsed);
        }
    }
});

if(typeof module === "object")
    module.exports = { CurrencyInput };
