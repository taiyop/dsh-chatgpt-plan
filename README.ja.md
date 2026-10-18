[English](README.md) | **日本語**

# dsh-chatgpt-plan

[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) でご自身の ChatGPT プランを利用するためのプラグインです。DSH プロファイルにインストールし、**Continue with ChatGPT** で個別にサインインしてプランの利用を承認することで、DSH のモデルセレクター内にある **ChatGPT Plan** プロバイダーから対象モデルを選択・利用できるようになります。

本プラグインは非公式の MIT ライセンスによるローカルプラグインです。各ユーザーが自身のアカウントで認証を行い、パッケージ内にアカウント、認証情報、共有クォータなどは一切含まれません。オープンソースアプリケーション向けに公開されている「Sign in with ChatGPT」プロトコル仕様に準拠して実装されており、API キーは不要です。また、他のアプリケーション（Codex や Pi など）の認証情報ファイルを読み込んだりインポートしたりすることもありません。

## 動作要件

| 項目 | バージョン / 要件 |
| --- | --- |
| Node.js | **>= 22.19** (`AbortSignal.any` のサポートが必須) |
| DeepSeek Harness | **0.2.1-alpha.4** または **0.2.1-rc.2**（この2バージョンのみ） |
| ChatGPT アカウント | OpenAI の現在のアプリ連携プログラム対象プランであり、サインイン時にプラン利用の認可が付与されていること |
| プラットフォーム | macOS / Linux（Windows は適切な ACL 保護が実装されるまで、安全のためフェイルクローズ設計により動作を拒否します） |

利用可能なモデルや利用制限は、サインインしたアカウントに対して OpenAI から返される内容に準じます。プラグインがメールアドレスやトークンのメタデータから有料ステータスを推測することはありません。DSH をアップグレードした際は互換性を再確認してください。

`0.2.1-rc.2` では、**互換性チェック、Cordis Loader 構成、モック SSE ストリーミング**を検証しています。実アカウントによる OAuth サインインおよび推論は**未確認**です。リリース前には `docs/MANUAL-VERIFICATION.md` の実アカウント検証が必要です。alpha.4 の対応宣言を維持していることも、実アカウントでの推論が検証済みであることを意味しません。

## インストール

パッケージ化された、またはリリースされている `.tgz` ファイル／レジストリから、実際に使用している DSH プロファイルにインストールします（DSH プロファイルとは `dsh --profile <name>` で開くディレクトリです。例: `~/.dsh/profiles/<name>`）：

```sh
dsh plugin --profile <profile> add dsh-chatgpt-plan-<version>.tgz
```

`dsh plugin add` を実行すると、プロファイルの `package.json` の `dependencies` にパッケージが記録され、`dsh.profile.bundles` に `dsh-chatgpt-plan` が追加され、プロファイル配下の `node_modules` にインストールされます。その後、バンドル内の `cordis.patch.yml` によって `chatgpt-plan` エントリが挿入され、起動時に Cordis Loader がパッケージ名から解決します。

rc.2 では、pi-ai が依存する未使用の Google プロバイダー関連パッケージに対して pnpm が `ERR_PNPM_IGNORED_BUILDS` を返す場合があります。これらのビルドスクリプトを明示的に拒否するには、インストールコマンドに `--allow-build '!@google/genai' --allow-build '!protobufjs'` を追加します。一度失敗した後の再実行では、成功しても `dsh.profile.bundles` への登録が抜ける場合があります。一覧に `dsh-chatgpt-plan` がなければ、次の手動編集手順で追加してください。

手動で設定する場合（`dsh plugin` を使用しない場合）: プロファイルの `package.json` を開き、`dependencies` に `"dsh-chatgpt-plan": "<version-or-file-spec>"` を、`dsh.profile.bundles` に `"dsh-chatgpt-plan"` を追加した上で、プロファイルディレクトリ内でパッケージマネージャー（npm 等）を実行してください。

インストールやアップグレードを行う際は、事前に DSH を完全に終了してください。再起動後、設定パネルに新しいセクションが追加されていることを確認します。

## 初回サインイン手順

1. **Settings → ChatGPT Plan**（追加された設定セクション）を開き、**Continue with ChatGPT** をクリックします。
2. ブラウザでローカルループバックのアカウント管理ページが開きます。再度 **Continue with ChatGPT** をクリックして OpenAI の認可フローを開始します。
3. `auth.openai.com` にてアカウントおよびアプリケーション名（**DeepSeek Harness ChatGPT Plan**）を確認し、画面の指示に従ってプランの利用を許可します。プランの利用を許可せずにサインインした場合、プラン無効状態として保存され、推論を実行することはできません。
4. アカウント管理ページに戻ると、アカウントが接続済みとなり、利用可能なモデル数が表示されます。モデル一覧が空の場合は、**Authorize plan use**（`prompt=consent` を伴うサインイン）または **Refresh model list** を実行してください。
5. DSH のセッションでモデルセレクターを開き、**ChatGPT Plan (Sign in with ChatGPT)** 配下のモデルを選択します。

## アカウント管理ページ

本プラグインは `http://127.0.0.1:<port>`（デフォルト優先ポート `18762`、ポート競合時はエフェメラルポートにフォールバック）で管理コンソールを実行します。起動ごとに必須の CSRF トークンが再生成されるため、ブックマークした URL だけではアクセスできません。必ず設定パネルのリンクから開いてください。

管理ページでは以下の操作が行えます:

- **Continue with ChatGPT** — アカウントを追加します。各登録ごとに独自のトークンとモデルカタログが保持され、メールアドレス等によって自動で統合されることはありません。
- **Switch to this account** — アクティブなアカウントを切り替えます。切り替えを行うと以前のアカウントの処理中リクエストは中断されます。常にいずれか 1 つのアカウントのみがアクティブになります。
- **Rename** — 「Personal」や「Work」などのローカル用表示名を付けます。
- **Sign in again / Authorize plan use** — アカウントの再認証またはプラン利用の再認可を行います。
- **Refresh model list** — `api.openai.com` からモデルカタログを再取得します。
- **Sign out** — リモートのリフレッシュトークン失効を試行した上で、ローカルのトークンを削除します。アカウント登録情報および発行された `client_id` は保持されるため、次回以降のサインインが素早く行えます。アプリケーション連携を完全に切断したい場合は、ChatGPT の設定 → セキュリティ → *Sign in with ChatGPT* → *DeepSeek Harness ChatGPT Plan* から切断してください。
- **Network** — プロキシ設定を切り替えます。`system`（環境変数 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY` を利用）、`direct`（直接接続）、または `http://127.0.0.1:7890` のような HTTP(S) `proxy` オリジンを指定できます。これはプラグイン内部の通信にのみ適用され、ブラウザは自身のネットワーク設定を使用します。

## セキュリティ設計

- 認証情報はプロファイルごとの保管庫 `<profile>/data/dsh-chatgpt-plan`（パーミッション `0700`）内に保存されます。OS のキーリング（`@napi-rs/keyring` がインストールされている場合）または `0600` の状態ファイル（`proper-lockfile` によるロック、`O_NOFOLLOW`、所有者/パーミッション/ハードリンク数の検証、fsync によるアトミックな書き込みで保護）に安全に格納されます。
- 管理サーバーは `127.0.0.1` のみにバインドし、固定 Host ヘッダー検証、Origin ホワイトリスト、起動ごとの CSRF トークンによって全リクエストを保護します。トークン情報がページ上、API レスポンス、ログに出力されることはありません。
- プラグインをアンインストールしても認証情報は**自動削除されません**。保管庫はユーザーデータとして扱われるため、アンインストールや再インストール時にも保持されます。完全に削除したい場合は、手動で `<profile>/data/dsh-chatgpt-plan` を削除してください。

詳細なセキュリティポリシーや脆弱性報告窓口については [SECURITY.md](SECURITY.md) を参照してください。

## 制限事項

「Sign in with ChatGPT」連携はプレビュープログラムであり、ダイレクトプランルートで受け入れられるリクエスト仕様は公開 API よりも制限されています:

- **ストリーミング専用** — すべてのリクエストは `stream: true` で送信されます。
- **`store: false` の強制** — このルートではサーバー側に会話は保存されません。再開可能な会話状態（`previous_response_id`、`conversation`、`background`）は破棄されます。
- **`system` ロールは非対応** — `system` ロールのメッセージは自動的に `developer` に書き換えられます。
- **ツールは `function` / `custom` のみ** — ツールは単一の `dsh` 名前空間配下にまとめられます。これ以外のツールタイプが含まれる場合、送信されずにリクエストが失敗します。
- **サンプリング制御パラメータは非対応** — `temperature`、`top_p`、`top_logprobs`、`max_output_tokens`、`service_tier`、`metadata` などのサポートされていないフィールドは削除されます（詳細は `src/adapter.ts` の `UNSUPPORTED_REQUEST_KEYS` を参照）。
- **フォールバックなし** — このルートは ChatGPT プランのみを使用します。従量課金や API キーへのフォールバック機能はなく、アカウントのプーリングやローテーションにも対応していません（アクティブなアカウントは常に 1 つ）。
- **トークンの有効期限はプロバイダー依存** — トークンのリフレッシュは `earliest_refresh_at` に従います。認可が失効または取り消された場合は再サインインが必要です。

## 開発

```sh
npm install        # 依存関係のインストール
npm run typecheck  # src/ および test/ の厳格な TypeScript 型チェック
npm test           # dist/ をビルド後、vitest スイートを実行
npm run build      # dist/ をビルド出力
npm pack           # インストール可能な tarball (.tgz) を作成
```

テストスイートは、OAuth ステートマシン（PKCE、state/nonce、JWKS 検証失敗ケース、リフレッシュローテーション、失効処理）、保管庫（ロック機構、パーミッション、バックエンド）、管理サーバーのリクエストゲート、アダプターのペイロード検証、ローカル SSE サーバーを介した実際の pi-ai ストリーミング、およびスクラッチプロファイルからパッケージ化されたプラグインを起動する実 Cordis Loader 構成を網羅しています。

**自動テストはすべてモック環境で実行されます**: OAuth/JWKS/トークンエンドポイント、Responses SSE ストリーム、OS キーリングはテストダブルに置き換えられています。テストが実際の ChatGPT アカウントと通信することはありません。リリース前に必要な実アカウントでの検証手順については、`docs/MANUAL-VERIFICATION.md` のチェックリストを参照してください。

## ファイル構成

```
src/types.ts       通信・永続化スキーマ（zod）、トークン非含有ビュー、PlanError 定義
src/storage.ts     認証情報保管庫（vault）：キーリングまたはロック付き 0600 ファイル、アトミック書き込み
src/oauth.ts       AuthManager：PKCE サインイン、リフレッシュ、失効処理、401 再試行
src/network.ts     プラグイン単位のディスパッチャー：system/direct/proxy、保管庫に永続化
src/adapter.ts     PiAiAdapter 連携：カタログ、planPayload 検証、シーム
src/management.ts  ループバック管理コンソール：Host/Origin/CSRF ゲート、トークン非含有 API
src/index.ts       Cordis 関数プラグイン：name/inject/Config/apply および終了処理
client.js          設定パネル用モジュール（__DSH_CHATGPT_PLAN__ グローバル変数を参照）
test/              vitest テストスイート（実際の Loader 構成・SSE ストリームテストを含む）
docs/              RESEARCH.md、DESIGN.md、MANUAL-VERIFICATION.md
```

## ライセンスと謝辞

MIT ライセンス（[LICENSE](LICENSE) 参照）。
設計コンセプトは、DSH ChatGPT Plan コントリビューターによる MIT ライセンスのリファレンスプラグイン `dsh-chatgpt-plan` から移植されました。
OpenAI の `sign-in-with-chatgpt-devkit` は商用利用不可ライセンスのため**組み込まれていません**。同 devkit のコード、アセット、プロトコル実装を参照またはコピーすることなく実装されています。詳細は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。
