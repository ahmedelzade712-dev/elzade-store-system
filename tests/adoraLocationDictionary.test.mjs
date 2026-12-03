import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import dictionary from "../adora_location_dictionary_v2.json" with { type: "json" };
import { bindLocationDictionary, extractContact, normalizeLocationKey } from "../supabase/functions/_shared/adoraOrderContact.mjs";

const psid = "fixture";
const phone = "0912345678";
const alternateDeliveryCities = ["طرابلس", "طرابلس صباحا", "المعيار سبيد"];
const cities = Object.keys(dictionary.city_aliases).map((name, i) => ({
  id: "c" + i, name, is_active: true, mayar_zone_id: i || null,
}));
cities.push({ id: "external", name: "الرجمة .", is_active: true, mayar_zone_id: 99 });
cities.push({ id: "carrier-zahra", name: "الظهرة", is_active: true, mayar_zone_id: 9 });
const areas = dictionary.areas.map((entry, i) => ({
  id: "a" + i, city_id: cities.find(c => c.name === entry.city_erp).id,
  name: entry.area_erp, is_active: true, mayar_subzone_id: i + 1,
}));
areas.push({ id: "external-area", city_id: "external", name: "الرجمة", is_active: true, mayar_subzone_id: 999 });
for (const [i, name] of alternateDeliveryCities.entries()) {
  const city_id = "alternative-" + i;
  cities.push({ id: city_id, name, is_active: true, mayar_zone_id: 50 + i });
  areas.push({ id: city_id + "-tajoura", city_id, name: "تاجوراء", is_active: true, mayar_subzone_id: 700 + i });
}

function contact(messages, catalog) {
  return extractContact({ psid, ...catalog, messages: messages.map(message => ({ from: { id: psid }, message })) });
}

function audit(catalog) {
  const bound = bindLocationDictionary(catalog.cities, catalog.areas);
  assert.deepEqual(bound.invalid, []);
  const statistics = { aliases: 0, spellings: 0, contextMatches: 0, reviewedAmbiguous: 0, reviewedUnavailable: 0, externalCollisions: 0 };
  for (const entry of dictionary.areas) {
    const city = catalog.cities.find(c => c.name === entry.city_erp);
    const area = catalog.areas.find(a => a.name === entry.area_erp && a.city_id === city.id);
    for (const alias of entry.proposed_aliases) {
      statistics.aliases++;
      const key = bound.keys.get(normalizeLocationKey(alias));
      const description = entry.city_erp + " / " + entry.area_erp + " / " + alias;
      assert.equal(key.areas.get(area.id), area, description);
      const sameCity = [...key.areas.values()].filter(area => area.city_id === city.id);
      const result = contact(["المدينة " + city.name + " المنطقة " + alias + " " + phone], catalog);
      const variants = new Set([key.key, key.key.replace(/(^| )(?=\p{L})/gu, "$1ال"), key.key.replace(/ه(?= |$)/gu, "ة")]);
      for (const variant of variants) {
        const alternate = contact(["المدينة " + city.name + " المنطقة " + variant + " " + phone], catalog);
        assert.equal(alternate.areaId ?? alternate.reason, result.areaId ?? result.reason, description + " / " + variant);
        statistics.spellings++;
      }
      if ([...key.areas.values()].some(area => area.city_id !== city.id)) {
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
      if (key.areas.size === 1 && (key.cities.size === 0 || key.cities.has(city.id) || city.name === "طرابلس (خاصة)") &&
          (city.name === "طرابلس (خاصة)" || area.mayar_subzone_id != null)) {
        assert.equal(contact([alias + " " + phone], catalog).areaId, area.id, description);
      }
    }
  }
  assert.equal(statistics.aliases, 479);
  return statistics;
}

test("all 242 dictionary rows and 479 aliases bind to exact ERP pairs and preserve actual conflicts", () => {
  assert.equal(dictionary.areas.length, 242);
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
  assert.equal(contact(["تاجوراء", phone], catalog).city, "طرابلس (خاصة)");
  assert.equal(contact(["المدينة طرابلس المنطقة تاجوراء", phone], catalog).city, "طرابلس (خاصة)");
  assert.equal(contact(["تاجورا رقم الهاتف " + phone], catalog).area, "تاجوراء");
  assert.equal(contact(["بنغازي تاجورا", phone], catalog).reason, "AMBIGUOUS_CITY");
  assert.equal(contact(["النادي الرياضي في الطريق رائع", phone], catalog).reason, "MISSING_CITY");
  assert.equal(contact(["شارع طرابلس", phone], catalog).city, "مصراتة .");
  assert.equal(contact(["مصراتة شارع طرابلس", phone], catalog).city, "مصراتة .");
});

test("same-city and external aliases never guess between different destinations", () => {
  const catalog = { cities, areas };
  assert.equal(contact(["المدينة بنغازي المنطقة طلحية", phone], catalog).reason, "AMBIGUOUS_AREA");
  assert.equal(contact(["الرجمة", phone], catalog).reason, "AMBIGUOUS_CITY");
  assert.equal(contact(["المدينة بنغازي المنطقة الرجمة", phone], catalog).city, "بنغازي .");
  for (const alias of ["الرويسات", "طريق المطار"]) {
    assert.equal(contact([alias, phone], catalog).reason, "AMBIGUOUS_CITY", alias);
  }
});

function assertNaturalAddresses(catalog) {
  for (const [messages, area] of [
    [["مكاني الظهرة", phone], "الظهرة"],
    [["الظهره لو سمحتي", phone], "الظهرة"],
    [["اني في بوسليم", phone], "أبو سليم"],
    [["تاجورا", phone], "تاجوراء"],
    [["طرابلس", "الظهرة", phone], "الظهرة"],
    [["الهضبة الشرقية", phone], "الهضبة الشرقية"],
    [["التوصيل في مشروع الهضبة لو سمحتي", phone], "مشروع الهضبة"],
  ]) {
    const result = contact(messages, catalog);
    assert.equal(result.city, "طرابلس (خاصة)", messages[0]);
    assert.equal(result.area, area, messages[0]);
    assert.equal(result.phone, phone, messages[0]);
  }
  for (const name of ["الرياضية", "الرياضيه", "رياضية", "رياضيه"]) {
    assert.equal(contact([name, phone], catalog).area, "الرياضية", name);
  }
  assert.equal(contact(["11 يونيو", phone], catalog).area, "11يوليو");
  for (const name of ["الظهرة", "الظهره", "ظهرة", "ظهره"]) {
    assert.equal(contact([name, phone], catalog).area, "الظهرة", name);
  }
  for (const name of ["طريق المطار", "الرويسات", "رويسات"]) {
    assert.equal(contact([name, phone], catalog).reason, "AMBIGUOUS_CITY", name);
  }
  assert.equal(contact(["الظهرتان", phone], catalog).reason, "MISSING_CITY");
  assert.equal(contact(["طرابلس الظهرة", "وفي بالي تاجورا", phone], catalog).reason, "AMBIGUOUS_AREA");
}

test("natural wording and independent messages preserve location and ambiguity rules", () => {
  assertNaturalAddresses({ cities, areas });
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
    assertNaturalAddresses(catalog);
    const tripoli = dictionary.areas.filter(area => area.city_erp === "طرابلس (خاصة)");
    assert.equal(tripoli.length, 92);
    const bound = bindLocationDictionary(catalog.cities, catalog.areas);
    for (const name of alternateDeliveryCities) {
      const city = catalog.cities.find(row => row.name === name);
      assert.ok(city, name);
      assert.ok(catalog.areas.some(area => area.city_id === city.id && area.name === "تاجوراء"), name);
      assert.equal(bound.citiesById.has(city.id), false, name);
      assert.equal(bound.active.some(area => area.city_id === city.id), false, name);
    }
    assert.equal(contact(["تاجوراء", phone], catalog).city, "طرابلس (خاصة)");
    for (const [city, name, subzone] of [
      ["مصراتة .", "قصر احمد", 1113],
      ["بنغازي .", "شارع جمال", 118],
      ["بنغازي .", "طريق المطار", 1028],
    ]) {
      const match = contact(["المدينة " + city + " المنطقة " + name, phone], catalog);
      assert.equal(match.city, city);
      assert.equal(catalog.areas.find(area => area.id === match.areaId)?.mayar_subzone_id, subzone);
    }
    for (const alias of ["الرويسات", "طريق المطار"]) {
      assert.equal(contact([alias, phone], catalog).reason, "AMBIGUOUS_CITY", alias);
    }
    console.log("Private Tripoli coverage", { areas: tripoli.length, aliases: tripoli.reduce((total, area) => total + area.proposed_aliases.length, 0) });
    console.log("Live ERP location audit", audit(catalog));
  });
}
