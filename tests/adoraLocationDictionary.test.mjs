import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import dictionary from "../adora_location_dictionary_v2.json" with { type: "json" };
import { bindLocationDictionary, extractContact, normalizeArabic } from "../supabase/functions/_shared/adoraOrderContact.mjs";

const psid = "fixture";
const phone = "0912345678";
const cities = Object.keys(dictionary.city_aliases).map((name, i) => ({
  id: "c" + i, name, is_active: true, mayar_zone_id: i || null,
}));
cities.push({ id: "external", name: "الرجمة .", is_active: true, mayar_zone_id: 99 });
const areas = dictionary.areas.map((entry, i) => ({
  id: "a" + i, city_id: cities.find(c => c.name === entry.city_erp).id,
  name: entry.area_erp, is_active: true, mayar_subzone_id: i + 1,
}));
areas.push({ id: "external-area", city_id: "external", name: "الرجمة", is_active: true, mayar_subzone_id: 999 });

function contact(messages, catalog) {
  return extractContact({ psid, ...catalog, messages: messages.map(message => ({ from: { id: psid }, message })) });
}

function audit(catalog) {
  const bound = bindLocationDictionary(catalog.cities, catalog.areas);
  assert.deepEqual(bound.invalid, []);
  const statistics = { aliases: 0, contextMatches: 0, reviewedAmbiguous: 0, reviewedUnavailable: 0, externalCollisions: 0 };
  for (const entry of dictionary.areas) {
    const city = catalog.cities.find(c => c.name === entry.city_erp);
    const area = catalog.areas.find(a => a.name === entry.area_erp && a.city_id === city.id);
    for (const alias of entry.proposed_aliases) {
      statistics.aliases++;
      const key = bound.keys.get(normalizeArabic(alias));
      const description = entry.city_erp + " / " + entry.area_erp + " / " + alias;
      assert.equal(key.areas.get(area.id).needsCity, entry.review_required_without_city, description);
      const sameCity = [...key.areas.values()].filter(({ area }) => area.city_id === city.id);
      const result = contact(["المدينة " + city.name + " المنطقة " + alias + " " + phone], catalog);
      if ([...key.areas.values()].some(({ area }) => area.city_id !== city.id)) {
        statistics.externalCollisions++;
        assert.equal(contact([alias + " " + phone], catalog).kind, "review", description);
      }
      if (sameCity.length !== 1) {
        statistics.reviewedAmbiguous++;
        assert.equal(result.reason, "AMBIGUOUS_AREA", description);
      } else if (city.name !== "طرابلس (خاصة)" && area.mayar_subzone_id == null) {
        statistics.reviewedUnavailable++;
        assert.equal(result.reason, "AREA_NOT_ELIGIBLE", description);
      } else {
        statistics.contextMatches++;
        assert.equal(result.areaId, area.id, description);
        assert.equal(result.cityId, city.id, description);
      }
      if (entry.review_required_without_city) {
        assert.equal(contact([alias + " " + phone], catalog).kind, "review", description);
      }
    }
  }
  assert.equal(statistics.aliases, 448);
  return statistics;
}

test("all 211 dictionary rows and 448 aliases bind to exact ERP pairs and honor review flags", () => {
  assert.equal(dictionary.areas.length, 211);
  audit({ cities, areas });
});

test("every reviewed city alias resolves to its official ERP city name", () => {
  const examples = { "طرابلس (خاصة)": "الفرناج", "مصراتة .": "الدافنية", "بنغازي .": "الليثي" };
  for (const [city, aliases] of Object.entries(dictionary.city_aliases)) {
    for (const alias of aliases) {
      const result = contact(["المدينة " + alias + " المنطقة " + examples[city], phone], { cities, areas });
      assert.equal(result.city, city, alias);
    }
  }
});

test("Tajoura aliases infer private Tripoli, conflicting cities and generic prose are held", () => {
  const catalog = { cities, areas };
  assert.equal(contact(["تاجورا", phone], catalog).area, "تاجوراء");
  assert.equal(contact(["تاجورا رقم الهاتف " + phone], catalog).area, "تاجوراء");
  assert.equal(contact(["بنغازي تاجورا", phone], catalog).reason, "AMBIGUOUS_CITY");
  assert.equal(contact(["النادي الرياضي في الطريق رائع", phone], catalog).reason, "MISSING_CITY");
  assert.equal(contact(["شارع طرابلس", phone], catalog).reason, "AREA_REQUIRES_EXPLICIT_CITY");
  assert.equal(contact(["مصراتة شارع طرابلس", phone], catalog).city, "مصراتة .");
});

test("same-city and external aliases never guess between different destinations", () => {
  const catalog = { cities, areas };
  assert.equal(contact(["المدينة بنغازي المنطقة طلحية", phone], catalog).reason, "AMBIGUOUS_AREA");
  assert.equal(contact(["الرجمة", phone], catalog).reason, "AMBIGUOUS_CITY");
  assert.equal(contact(["المدينة بنغازي المنطقة الرجمة", phone], catalog).city, "بنغازي .");
});

test("a missing or duplicate exact ERP pair blocks the approved alias", () => {
  const canonical = areas.find(area => area.name === "تاجوراء");
  for (const invalid of [areas.filter(area => area !== canonical), [...areas, { ...canonical, id: "duplicate" }]]) {
    assert.equal(contact(["تاجورا", phone], { cities, areas: invalid }).reason, "LOCATION_DICTIONARY_ERP_MISMATCH");
  }
});

test("an unreviewed new official area cannot be used in one of the dictionary cities", () => {
  const city = cities.find(row => row.name === "طرابلس (خاصة)");
  const unreviewed = { id: "new-area", city_id: city.id, name: "منطقة تجريبية جديدة", is_active: true };
  assert.equal(contact(["المدينة طرابلس المنطقة منطقة تجريبية جديدة", phone], {
    cities, areas: [...areas, unreviewed],
  }).reason, "AREA_NOT_IN_APPROVED_DICTIONARY");
});

if (process.env.ADORA_LOCATION_ERP_AUDIT) {
  test("all approved aliases against every currently active ERP destination", () => {
    const catalog = JSON.parse(readFileSync(process.env.ADORA_LOCATION_ERP_AUDIT, "utf8"));
    console.log("Live ERP location audit", audit(catalog));
  });
}
