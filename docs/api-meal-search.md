# 検索API（iOSアプリ「今日の食事」用）

実装: `routes/apiMeal.js`（`/api/meal` 配下）
テスト: `test/api-meal-search.test.mjs`

すべて `Authorization: Bearer <token>`（`POST /api/meal/login` で取得）が必要です。
トークンがない／無効な場合は `401` を返します。結果は最大100件です。

## GET /api/meal/search/facets

検索条件の選択肢を返します。

| パラメータ | 必須 | 内容 |
|---|---|---|
| `groupId` | 任意 | 指定するとそのグループ専用の食材・調味料の分類も含める（アクセス権がない場合は無視） |

```json
{
  "recipeGenres": ["和食", "洋食"],
  "recipeKinds": ["主菜", "汁物"],
  "ingredientClassifications": ["野菜", "肉類"],
  "seasoningClassifications": ["基本調味料"]
}
```

## GET /api/meal/search/recipes

非公開（`isPrivate: true`）でないレシピを検索します。

| パラメータ | 必須 | 内容 |
|---|---|---|
| `q` | 任意 | フリーワード（名前・読み・メニュー・調理法に部分一致） |
| `genre` | 任意 | ジャンル（`junle` に完全一致） |
| `kind` | 任意 | 種類（`kind` に完全一致） |

```json
{
  "recipes": [
    { "id": "...", "name": "肉じゃが", "imageUrl": "...", "url": "https://...",
      "genre": "和食", "kind": "主菜", "category": "煮物", "cook": "煮る", "time": "30分" }
  ]
}
```

## GET /api/meal/search/ingredients
## GET /api/meal/search/seasonings

共通マスタと、指定グループ専用の食材／調味料を検索します。

| パラメータ | 必須 | 内容 |
|---|---|---|
| `q` | 任意 | フリーワード（名前・読みに部分一致） |
| `classification` | 任意 | 分類（完全一致） |
| `groupId` | 任意 | グループ専用データを含める（アクセス権がない場合は無視） |

```json
{
  "items": [
    { "id": "...", "name": "にんじん", "classification": "野菜", "yomi": "にんじん",
      "energy": 35, "water": null, "protein": 0.7, "lipid": null, "carbohydrate": null,
      "units": ["本", "g"], "season": ["秋"], "month": ["10月"],
      "wikiUrl": "https://ja.wikipedia.org/wiki/...", "imageUrl": "https://...", "comment": "" }
  ]
}
```

調味料では `season` / `month` は常に空配列です。栄養値が未登録の項目は `null` です。
