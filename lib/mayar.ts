const MAYAR_GRAPHQL_ENDPOINT =
  process.env.MAYAR_GRAPHQL_ENDPOINT ||
  "https://mayar.lg.accuratess.com:8443/graphql";

const MAYAR_USERNAME = process.env.MAYAR_USERNAME;
const MAYAR_PASSWORD = process.env.MAYAR_PASSWORD;

export const MAYAR_SERVICE_ID = Number(
  process.env.MAYAR_SERVICE_ID || 1
);

type GraphqlResponse<T> = {
  data?: T;
  errors?: { message: string; [key: string]: any }[];
};

export type MayarDropdownEntry = {
  id: number;
  code?: string | null;
  name: string;
};

export type MayarZone = MayarDropdownEntry;

export type MayarServiceFilter = {
  serviceId: number;
  customerTypeCode: string;
  fromZoneId: number;
  fromSubzoneId: number;
};

export type MayarShipmentInput = {
  refNumber?: string;
  recipientName?: string;
  recipientPhone: string;
  recipientMobile: string;
  recipientAddress: string;
  recipientZoneId: number;
  recipientSubzoneId: number;
  price?: number;
  piecesCount?: number;
  returnPiecesCount?: number;
  parcelType?: "full_delivery" | "exchange";
  openable?: boolean;
  shippingIncluded?: boolean;
  notes?: string;
};

function toPositiveInteger(value: unknown, fallback = 1) {
  const parsed = Number(value);

  if (!Number.isFinite(parsed)) {
    return fallback;
  }

  return Math.max(1, Math.trunc(parsed));
}

export async function mayarGraphql<T>(
  query: string,
  variables?: Record<string, any>,
  token?: string
): Promise<T> {
  const response = await fetch(MAYAR_GRAPHQL_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      query,
      variables: variables || {},
    }),
    cache: "no-store",
  });

  const json = (await response.json()) as GraphqlResponse<T>;

  if (!response.ok) {
    throw new Error(
      `Mayar HTTP error ${response.status}: ${JSON.stringify(json)}`
    );
  }

  if (json.errors && json.errors.length > 0) {
    throw new Error(JSON.stringify(json.errors, null, 2));
  }

  if (!json.data) {
    throw new Error("Mayar API returned no data");
  }

  return json.data;
}

export async function mayarLogin() {
  if (!MAYAR_USERNAME || !MAYAR_PASSWORD) {
    throw new Error(
      "MAYAR_USERNAME أو MAYAR_PASSWORD غير موجودة في .env.local"
    );
  }

  const query = `
    mutation Login($input: LoginInput!) {
      login(input: $input) {
        token
        user {
          id
          username
          active
        }
      }
    }
  `;

  const data = await mayarGraphql<{
    login: {
      token: string;
      user: {
        id: number;
        username: string;
        active: boolean;
      };
    };
  }>(query, {
    input: {
      username: MAYAR_USERNAME,
      password: MAYAR_PASSWORD,
      rememberMe: true,
    },
  });

  return data.login;
}

export async function mayarListCountries(
  token: string
): Promise<MayarDropdownEntry[]> {
  const query = `
    query ListCountries {
      listCountriesDropdown {
        id
        name
      }
    }
  `;

  const data = await mayarGraphql<{
    listCountriesDropdown: MayarDropdownEntry[];
  }>(query, {}, token);

  return data.listCountriesDropdown || [];
}

export async function mayarListZones(
  token: string,
  input: Record<string, any> = {}
): Promise<MayarZone[]> {
  const query = `
    query ListZones($input: ListZonesFilterInput) {
      listZonesDropdown(input: $input) {
        id
        code
        name
      }
    }
  `;

  const data = await mayarGraphql<{
    listZonesDropdown: MayarZone[];
  }>(query, { input }, token);

  return data.listZonesDropdown || [];
}

export async function mayarListCitiesByCountry(
  token: string,
  countryId: number
): Promise<MayarZone[]> {
  return mayarListZones(token, {
    active: true,
    countryId: Number(countryId),
  });
}

export async function mayarListAreasByCity(
  token: string,
  countryId: number,
  cityId: number
): Promise<MayarZone[]> {
  return mayarListZones(token, {
    active: true,
    countryId: Number(countryId),
    parentId: Number(cityId),
  });
}

export async function mayarListDestinationCities(
  token: string,
  serviceFilter: MayarServiceFilter
) {
  return mayarListZones(token, {
    active: true,
    service: serviceFilter,
  });
}

export async function mayarListDestinationAreas(
  token: string,
  cityId: number,
  serviceFilter: MayarServiceFilter
) {
  return mayarListZones(token, {
    active: true,
    parentId: cityId,
    service: serviceFilter,
  });
}

export async function mayarListShippingServices(token: string) {
  const query = `
    query ListShippingServices($input: ListShippingServicesFilterInput) {
      listShippingServicesDropdown(input: $input) {
        id
        name
      }
    }
  `;

  const data = await mayarGraphql<{
    listShippingServicesDropdown: {
      id: number;
      name: string;
    }[];
  }>(query, { input: { active: true } }, token);

  return data.listShippingServicesDropdown || [];
}

export async function mayarListShipmentTypes(
  token: string
): Promise<MayarDropdownEntry[]> {
  const query = `
    query ListShipmentTypes($serviceId: Int, $mobileActive: Boolean) {
      listShipmentTypesDropdown(
        serviceId: $serviceId
        mobileActive: $mobileActive
      ) {
        id
        code
        name
      }
    }
  `;

  const data = await mayarGraphql<{
    listShipmentTypesDropdown: MayarDropdownEntry[];
  }>(
    query,
    {
      serviceId: MAYAR_SERVICE_ID,
      mobileActive: true,
    },
    token
  );

  return data.listShipmentTypesDropdown || [];
}

export async function mayarSaveShipment(
  token: string,
  shipmentInput: MayarShipmentInput
) {
  const query = `
    mutation SaveShipment($input: ShipmentInput!) {
      saveShipment(input: $input) {
        id
        code
        trackingUrl
        recipientName
        recipientPhone
        recipientMobile
        recipientAddress
        price
        deliveryFees
        totalAmount
        piecesCount
        returnPiecesCount
        type {
          id
          code
          name
        }
        recipientZone {
          id
          name
        }
        recipientSubzone {
          id
          name
        }
      }
    }
  `;

  const isExchange =
    (shipmentInput.parcelType || "full_delivery") === "exchange";

  const piecesCount = toPositiveInteger(
    shipmentInput.piecesCount,
    1
  );

  const returnPiecesCount = toPositiveInteger(
    shipmentInput.returnPiecesCount,
    1
  );

  const input: Record<string, any> = {
    refNumber: shipmentInput.refNumber,
    serviceId: MAYAR_SERVICE_ID,
    recipientName:
      shipmentInput.recipientName || "بدون اسم",
    recipientPhone:
      shipmentInput.recipientPhone,
    recipientMobile:
      shipmentInput.recipientMobile ||
      shipmentInput.recipientPhone,
    recipientAddress:
      shipmentInput.recipientAddress || "-",
    recipientZoneId:
      Number(shipmentInput.recipientZoneId),
    recipientSubzoneId:
      Number(shipmentInput.recipientSubzoneId),

    /*
     * FDP = تسليم كامل الطرد.
     * PTP = طرد مقابل طرد، وهو نوع شحنة الاستبدال.
     */
    typeCode: isExchange ? "PTP" : "FDP",

    openableCode:
      shipmentInput.openable === false ? "N" : "Y",
    paymentTypeCode: "COLC",
    priceTypeCode:
      shipmentInput.shippingIncluded === true ? "INCLD" : "EXCLD",
    price: isExchange
      ? 0
      : Number(shipmentInput.price || 0),
    piecesCount,
    weight: 1,
    notes: shipmentInput.notes || "",
  };

  /*
   * في طرد مقابل طرد PTP يجب إرسال عدد القطع المسترجعة
   * كعدد صحيح موجب يساوي 1 أو أكثر.
   */
  if (isExchange) {
    input.returnPiecesCount = returnPiecesCount;
  }

  const data = await mayarGraphql<{
    saveShipment: {
      id: number;
      code: string;
      trackingUrl: string;
      recipientName: string | null;
      recipientPhone: string | null;
      recipientMobile: string;
      recipientAddress: string;
      price: number;
      deliveryFees: number;
      totalAmount: number;
      piecesCount: number | null;
      returnPiecesCount: number | null;
      type: {
        id: number;
        code: string;
        name: string;
      } | null;
      recipientZone: {
        id: number;
        name: string;
      };
      recipientSubzone: {
        id: number;
        name: string;
      };
    };
  }>(query, { input }, token);

  return data.saveShipment;
}

export async function mayarFindShipmentByReference(token: string, reference: string) {
  type Shipment = { id: number; code: string; refNumber: string; trackingUrl: string | null };
  const query = `
    query FindMayarShipment($input: ListShipmentsFilterInput, $first: Int!, $page: Int) {
      listShipments(input: $input, first: $first, page: $page) {
        paginatorInfo { hasMorePages }
        data { id code refNumber trackingUrl }
      }
    }
  `;
  const data = await mayarGraphql<{
    listShipments: { paginatorInfo: { hasMorePages: boolean }; data: Shipment[] };
  }>(query, { input: { search: reference }, first: 100, page: 1 }, token);
  const result = data.listShipments;
  if (result?.paginatorInfo?.hasMorePages !== false || !Array.isArray(result.data)) return null;
  const matches = result.data.filter((shipment) => shipment.refNumber === reference);
  const shipment = matches.length === 1 ? matches[0] : null;
  return shipment && Number.isInteger(shipment.id) && shipment.id > 0 &&
    typeof shipment.code === "string" && shipment.code.trim() ? shipment : null;
}
