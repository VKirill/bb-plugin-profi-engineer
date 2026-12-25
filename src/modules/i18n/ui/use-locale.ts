import { useMemo } from "react";
import { experimental_useRpcQuery } from "@get-bb/plugin-sdk/app";
import { clientReadContract } from "../../../client-contract";
import { resolveLocale, t, type I18nKey, type Locale } from "../index";

export function useProfiLocale(): {
  locale: Locale;
  tr: (key: I18nKey, vars?: Record<string, string | number>) => string;
} {
  const prefsQuery = experimental_useRpcQuery({
    contract: clientReadContract,
    method: "getPrefs",
    input: {},
  });
  const pref = prefsQuery.data?.uiLocale ?? "auto";
  const locale = useMemo(() => resolveLocale(pref), [pref]);
  const tr = useMemo(
    () => (key: I18nKey, vars?: Record<string, string | number>) => t(key, vars, locale),
    [locale],
  );
  return { locale, tr };
}
