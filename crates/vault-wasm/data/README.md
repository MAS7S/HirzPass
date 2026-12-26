`collation-en-ar.postcard` holds the Unicode sorting rules for English and Arabic (CLDR 49, ICU 79.1). It has no user data.
The complete rules of all languages would add 1.2 MB to the browser module instead of 0.8 MB.

Made with `icu4x-datagen` 2.4.0:

```
icu4x-datagen --cldr-root cldr-49.0.0-json-full.zip --icuexport-root icu4x-icuexportdata-79.1rc.zip \
  --locales en ar --format blob --out collation-en-ar.postcard \
  --markers CollationTailoringV1 CollationDiacriticsV1 CollationJamoV1 CollationMetadataV1 CollationReorderingV1 \
  CollationRootV1 CollationSpecialPrimariesV1 NormalizerNfdDataV1 NormalizerNfdTablesV1 NormalizerNfkdTablesV1
```
