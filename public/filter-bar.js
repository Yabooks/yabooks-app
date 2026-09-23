const { ref, watch, computed } = (typeof Vue === "undefined") ? require("vue") : Vue;

/* <filter-bar :keys="[ 'name', 'date', 'posted' ]" :types="[ 'text', 'datetime-local', 'checkbox' ]"
 *     :labels="[ 'Name', 'Date', 'Posted' ]" :texts="{ search: 'Suchen' }" :query="currentMongoQuery"
 *     @update="filterApplied($event)"></filter-bar>
 *
 * `labels` are display names for the keys and `texts` overrides any of the UI texts in `defaultTexts` (for translations);
 * `texts.operatorLabels` and `texts.operatorTitles` map Mongo operators (e.g. "$regex") to display names and tooltips.
 *
 * The optional `query` prop restores the filter bar from a Mongo query that was previously
 * emitted via `update` (e.g. when navigating back in the browser history).
 */

const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const unescapeRegex = (text) => String(text).replace(/\\(.)/g, "$1");

const defaultValueForType = (type) => (type === "checkbox") ? false : "";

const defaultTexts = (
{
    and: "AND",
    or: "OR",
    combineWithAnd: "combine conditions with AND instead",
    combineWithOr: "combine conditions with OR instead",
    field: "field",
    operator: "operator",
    value: "value",
    yes: "yes",
    no: "no",
    addCondition: "+ condition",
    addConditionTitle: "add condition",
    addGroup: "+ ( group )",
    addGroupTitle: "add group of conditions",
    removeCondition: "remove condition",
    removeGroup: "remove group",
    filter: "filter",
    clear: "clear",
    clearTitle: "remove all filters",
    search: "search",
    searchTitle: "apply filters",
    operatorLabels: {},
    operatorTitles: {}
});

const humanize = (key) => String(key ?? "").replace(/[_.]/g, " ");

// component styles, injected once per page so that the filter bar looks the same in every app
if(typeof document !== "undefined" && !document.getElementById("yb-filter-bar-style"))
{
    let style = document.createElement("style");
    style.id = "yb-filter-bar-style";
    style.textContent = `
        .yb-filter-bar { display: flex; flex-wrap: nowrap; align-items: flex-start; gap: 12px; padding: 12px 14px;
            background: #fff; border: 1px solid #ffe4d6; border-radius: 12px; box-shadow: 0 1px 3px rgba(249, 143, 94, .08);
            font-size: 14px; color: #1e293b; box-sizing: border-box; }
        .yb-filter-bar * { box-sizing: border-box; font-family: inherit; }
        .yb-fb-icon { flex: 0 0 auto; width: 34px; height: 34px; display: flex; align-items: center; justify-content: center;
            border-radius: 8px; background: #fff7ed; color: #F98F5E; }
        .yb-fb-group { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex: 1 1 auto; min-width: 0; }
        .yb-fb-group.nested { flex: 0 1 auto; padding: 8px 10px; border: 1px dashed #fdc9ae; border-radius: 10px; background: #fffaf7; }
        .yb-fb-rule { display: inline-flex; align-items: stretch; height: 34px; max-width: 100%; background: #fff;
            border: 1px solid #fed7aa; border-radius: 8px; overflow: hidden; transition: border-color .15s ease, box-shadow .15s ease; }
        .yb-fb-rule:hover { border-color: #fdc9ae; }
        .yb-fb-rule:focus-within { border-color: #F98F5E; box-shadow: 0 0 0 3px rgba(249, 143, 94, .15); }
        .yb-fb-rule select, .yb-fb-rule input { height: 100%; margin: 0; border: none; outline: none; background: transparent;
            font-size: 14px; color: inherit; }
        .yb-fb-rule select { appearance: none; -webkit-appearance: none; cursor: pointer; padding: 0 26px 0 10px;
            background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%23ea580c' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
            background-repeat: no-repeat; background-position: right 9px center; }
        .yb-fb-rule .yb-fb-key { font-weight: 600; color: #9a3412; background-color: #fff7ed; }
        .yb-fb-rule .yb-fb-op { color: #64748b; border-left: 1px solid #ffe4d6; border-right: 1px solid #ffe4d6; }
        .yb-fb-rule .yb-fb-value { flex: 1 1 auto; width: 160px; min-width: 80px; padding: 0 10px; }
        .yb-fb-rule .yb-fb-value[type=datetime-local] { width: 200px; }
        .yb-fb-rule .yb-fb-value::placeholder { color: #cbd5e1; }
        .yb-fb-toggle { display: inline-flex; align-items: center; gap: 6px; padding: 0 10px; cursor: pointer; user-select: none; color: #64748b; }
        .yb-fb-toggle input { width: 16px; height: 16px; accent-color: #F98F5E; cursor: pointer; }
        .yb-fb-remove { flex: 0 0 auto; width: 30px; border: none; border-left: 1px solid #ffe4d6; background: transparent;
            color: #94a3b8; font-size: 18px; line-height: 1; cursor: pointer; transition: color .15s ease, background .15s ease; }
        .yb-fb-remove:hover { color: #dc2626; background: #fef2f2; }
        .yb-fb-group.nested > .yb-fb-remove { height: 26px; width: 26px; border: none; border-radius: 6px; }
        .yb-fb-connector { height: 22px; padding: 0 8px; border: 1px solid #e2e8f0; border-radius: 100px; background: #f1f5f9;
            color: #475569; font-size: 11px; font-weight: 700; letter-spacing: .05em; cursor: pointer; transition: all .15s ease; }
        .yb-fb-connector:hover { border-color: #fdc9ae; background: #fff7ed; color: #ea580c; }
        .yb-fb-add { height: 34px; padding: 0 12px; border: 1px dashed #fdc9ae; border-radius: 8px; background: transparent;
            color: #ea580c; font-size: 13px; font-weight: 600; cursor: pointer; white-space: nowrap; transition: background .15s ease; }
        .yb-fb-group.nested .yb-fb-add { height: 28px; padding: 0 10px; font-size: 12px; }
        .yb-fb-add:hover { background: #fff7ed; border-style: solid; }
        .yb-fb-actions { display: flex; gap: 8px; margin-left: auto; }
        .yb-fb-actions button { height: 34px; padding: 0 16px; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer;
            transition: background .15s ease, color .15s ease; }
        .yb-fb-clear { border: 1px solid transparent; background: transparent; color: #64748b; }
        .yb-fb-clear:hover { background: #f1f5f9; color: #1e293b; }
        .yb-fb-apply { border: 1px solid #F98F5E; background: #F98F5E; color: #fff; box-shadow: 0 1px 2px rgba(249, 143, 94, .3); }
        .yb-fb-apply:hover { background: #f47a42; border-color: #f47a42; }
        .yb-filter-bar button:focus-visible { outline: 2px solid #F98F5E; outline-offset: 2px; }
        @media (max-width: 600px) { .yb-filter-bar { flex-wrap: wrap; } .yb-fb-rule { width: 100%; } .yb-fb-rule .yb-fb-key { flex: 1 1 auto; min-width: 0; } .yb-fb-rule .yb-fb-value { width: 0; } .yb-fb-actions { width: 100%; } .yb-fb-actions button { flex: 1; } }
    `;
    document.head.appendChild(style);
}

class Rule
{
    constructor(key, operator, value)
    {
        this.type = "rule";
        this.key = key;
        this.operator = operator;
        this.value = value;
    }

    isComplete()
    {
        return !!this.key && !!this.operator && this.value !== "" && this.value !== undefined && this.value !== null;
    }

    toMongoQuery(getType)
    {
        let keyType = getType(this.key), value = this.value;

        if(keyType === "checkbox")
            value = (value === true || value === "on" || value === "true");
        else if(keyType === "number")
            value = parseFloat(value);
        else if(keyType === "datetime-local" || keyType === "date")
            value = { $date: value };

        let query = {};
        if(this.operator.mongo === "$regex") // "contains", case-insensitive
            query[this.key] = { $regex: escapeRegex(value), $options: "i" };
        else query[this.key] = { [this.operator.mongo]: value };
        return query;
    }
};

class Group
{
    constructor(operator, rules)
    {
        this.type = "group";
        this.operator = operator || "$and";
        this.rules = rules || [];
    }

    isComplete()
    {
        return this.rules.some(rule => rule.isComplete());
    }

    toMongoQuery(getType)
    {
        let rules = this.rules.filter(rule => rule.isComplete());
        if(rules.length === 0)
            return {};

        return { [this.operator]: rules.map(rule => rule.toMongoQuery(getType)) };
    }

    /** reconstructs a group from a query previously created by toMongoQuery() or a simple `{ key: value }` query;
      * parts of the query that cannot be represented by the filter bar are ignored */
    static fromMongoQuery(query, operators)
    {
        const findOperator = (mongo) => operators.find(operator => operator.mongo === mongo);

        const parseValue = (value) => (value && typeof value === "object" && "$date" in value) ? value.$date : value;

        const parse = (query) =>
        {
            if(!query || typeof query !== "object" || Array.isArray(query))
                return [];

            let parts = [];
            for(let key of Object.keys(query))
            {
                let condition = query[key];

                if(key === "$and" || key === "$or")
                {
                    if(Array.isArray(condition))
                        parts.push(new Group(key, condition.flatMap(parse)));
                }

                else if(key.startsWith("$"))
                    continue; // unsupported top-level operator

                else if(condition && typeof condition === "object" && !Array.isArray(condition) && !("$date" in condition))
                {
                    if("$regex" in condition && findOperator("$regex"))
                        parts.push(new Rule(key, findOperator("$regex"), unescapeRegex(condition.$regex)));
                    else for(let op of Object.keys(condition))
                        if(findOperator(op))
                            parts.push(new Rule(key, findOperator(op), parseValue(condition[op])));
                }

                else if(findOperator("$eq")) // plain equality, e.g. { tags: "invoice" }
                    parts.push(new Rule(key, findOperator("$eq"), parseValue(condition)));
            }
            return parts;
        };

        let parts = parse(query);
        if(parts.length === 1 && parts[0].type === "group")
            return parts[0];
        return new Group("$and", parts);
    }
};

const FilterBarGroup = (
{
    props:
    {
        keys: {
            type: Array,
            required: true
        },
        operators: {
            type: Array,
            required: true
        },
        types: {
            type: Array,
            required: true
        },
        labels: {
            type: Array,
            default: null
        },
        self: {
            type: Group,
            required: true
        },
        nested: {
            type: Boolean,
            default: false
        },
        t: { // UI texts, see defaultTexts
            type: Object,
            required: true
        }
    },

    emits: [ "remove" ],

    setup(props)
    {
        const getType = (key) =>
        {
            let index = props.keys.indexOf(key);
            return props.types?.[index] || "text";
        };

        const newRule = () =>
        {
            let key = props.keys?.[0];
            return new Rule(key, props.operators?.[0], defaultValueForType(getType(key)));
        };

        const changeKey = (rule) =>
        {
            // make sure the value remains compatible with the input type of the newly selected key
            let type = getType(rule.key);
            if(type === "checkbox")
                rule.value = (rule.value === true);
            else if(typeof rule.value === "boolean")
                rule.value = defaultValueForType(type);
            else if((type === "datetime-local" || type === "date" || type === "number") && rule.value !== "")
                rule.value = "";
        };

        const addGroup = () =>
        {
            props.self.rules.push(new Group("$and", [ newRule() ]));
        };

        const addRule = () =>
        {
            props.self.rules.push(newRule());
        };

        const removeRule = (index) =>
        {
            props.self.rules.splice(index, 1);
        };

        const toggleOperator = () =>
        {
            props.self.operator = (props.self.operator == "$and") ? "$or" : "$and";
        };

        return { humanize, getType, changeKey, addGroup, addRule, removeRule, toggleOperator };
    },

    template: `
        <div class="yb-fb-group" :class="{ nested }">
            <template v-for="(rule, index) in self.rules" :key="index">
                <button v-if="index > 0" type="button" class="yb-fb-connector" @click="toggleOperator"
                    :title="self.operator == '$and' ? t.combineWithOr : t.combineWithAnd">
                    {{ self.operator == "$or" ? t.or : t.and }}
                </button>
                <div v-if="rule.type == 'rule'" class="yb-fb-rule">
                    <select v-model="rule.key" @change="changeKey(rule)" class="yb-fb-key" :title="t.field">
                        <option v-for="(key, keyIndex) in keys" :key="key" :value="key">
                            {{ labels?.[keyIndex] ?? humanize(key) }}
                        </option>
                    </select>
                    <select v-model="rule.operator" class="yb-fb-op" :title="t.operator">
                        <option v-for="operator in operators" :key="operator.mongo" :value="operator"
                            :title="t.operatorTitles?.[operator.mongo] ?? operator.title">
                            {{ t.operatorLabels?.[operator.mongo] ?? operator.display }}
                        </option>
                    </select>
                    <label v-if="getType(rule.key) == 'checkbox'" class="yb-fb-toggle">
                        <input v-model="rule.value" type="checkbox" />
                        {{ rule.value ? t.yes : t.no }}
                    </label>
                    <input v-else v-model="rule.value" :type="getType(rule.key)" class="yb-fb-value" :placeholder="t.value" />
                    <button type="button" class="yb-fb-remove" @click="removeRule(index)" :title="t.removeCondition">&times;</button>
                </div>
                <filter-bar-group v-if="rule.type == 'group'" :keys="keys" :labels="labels" :operators="operators" :types="types"
                    :t="t" :self="rule" nested @remove="removeRule(index)"></filter-bar-group>
            </template>
            <button type="button" class="yb-fb-add" @click="addRule" :title="t.addConditionTitle">{{ t.addCondition }}</button>
            <button type="button" class="yb-fb-add" @click="addGroup" :title="t.addGroupTitle">{{ t.addGroup }}</button>
            <button v-if="nested" type="button" class="yb-fb-remove" @click="$emit('remove')" :title="t.removeGroup">&times;</button>
        </div>
    `
});

FilterBarGroup.components = {
    FilterBarGroup
};

const FilterBar = (
{
    props:
    {
        keys: {
            type: Array,
            required: true
        },
        operators: {
            type: Array,
            default: () => [
                { display: "=", mongo: "$eq", title: "equals" },
                { display: "\u2260", mongo: "$ne", title: "does not equal" },
                { display: "<", mongo: "$lt", title: "less than" },
                { display: "\u2264", mongo: "$lte", title: "less than or equal" },
                { display: ">", mongo: "$gt", title: "greater than" },
                { display: "\u2265", mongo: "$gte", title: "greater than or equal" },
                { display: "contains", mongo: "$regex", title: "contains (case-insensitive)" }
            ]
        },
        types: {
            type: Array,
            default: () => []
        },
        labels: { // optional display names for keys, e.g. translations
            type: Array,
            default: null
        },
        texts: { // optional overrides of defaultTexts, e.g. translations
            type: Object,
            default: () => ({})
        },
        query: {
            type: Object,
            default: null
        }
    },

    emits: [ "update" ],

    components: { FilterBarGroup },

    setup(props, { emit })
    {
        const getType = (key) =>
        {
            let index = props.keys.indexOf(key);
            return props.types?.[index] || "text";
        };

        const emptyGroup = () =>
        {
            let key = props.keys?.[0];
            return new Group("$and", [ new Rule(key, props.operators?.[0], defaultValueForType(getType(key))) ]);
        };

        const self = ref(emptyGroup());

        // restore filter bar state whenever the host page passes another query, e.g. after history.back()
        watch(() => props.query, (query) =>
        {
            let group = (query && Object.keys(query).length > 0) ? Group.fromMongoQuery(query, props.operators) : null;
            self.value = (group && group.rules.length > 0) ? group : emptyGroup();
        }, { immediate: true });

        const t = computed(() => (
        {
            ...defaultTexts,
            ...props.texts,
            operatorLabels: { ...defaultTexts.operatorLabels, ...props.texts?.operatorLabels },
            operatorTitles: { ...defaultTexts.operatorTitles, ...props.texts?.operatorTitles }
        }));

        return (
        {
            self,
            t,

            applyFilters: () =>
            {
                emit("update", self.value.toMongoQuery(getType));
            },

            clearFilters: () =>
            {
                self.value = emptyGroup();
                emit("update", {});
            },

            applyOnEnter: (event) =>
            {
                if(event.target?.tagName === "INPUT") // buttons already react to enter with a click
                    emit("update", self.value.toMongoQuery(getType));
            }
        });
    },

    template: `
        <div class="yb-filter-bar" @keyup.enter="applyOnEnter">
            <div class="yb-fb-icon" :title="t.filter">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M3 4h18l-7 8.5V19l-4 2v-8.5z"/>
                </svg>
            </div>
            <filter-bar-group :keys="keys" :labels="labels" :operators="operators" :types="types" :t="t" :self="self"></filter-bar-group>
            <div class="yb-fb-actions">
                <button type="button" class="yb-fb-clear" @click="clearFilters" :title="t.clearTitle">{{ t.clear }}</button>
                <button type="button" class="yb-fb-apply" @click="applyFilters" :title="t.searchTitle">{{ t.search }}</button>
            </div>
        </div>
    `
});

if(typeof module === "object")
    module.exports = { FilterBar };
