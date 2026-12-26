// What the gate on spec changes answers for a line in any script. A removed line
// replaced by a longer one that keeps all of its words is no weakening; one that
// lost a word is. Each case goes in through the gate as the diff the engine
// hands it. No added line here holds one of the gate's English strict keywords,
// so only the words decide.
import { describe, expect, it } from "vitest";
import { classifyDiff, gateAdditiveDiff } from "./gates.js";

const diffOf = (removed: string, added: string) =>
  ["--- a/spec/product.md", "+++ b/spec/product.md", "@@ -1,2 +1,2 @@", " # Spec", `-${removed}`, `+${added}`].join("\n");

const halts = (removed: string, added: string) => gateAdditiveDiff(diffOf(removed, added)) !== null;

/** A line no longer than the old one halts whatever its words: no case may rest on that. */
const longer = (removed: string, added: string) => added.length > removed.length * 1.2;

/** How the words were compared before every script was read. Frozen: do not update. */
function asciiMostWords(haystack: string, needle: string): boolean {
  const words = needle.toLowerCase().match(/\b\w{3,}\b/g) || [];
  if (words.length === 0) return false;
  const lower = haystack.toLowerCase();
  return words.filter((w) => lower.includes(w)).length / words.length >= 0.7;
}
const haltedBefore = (removed: string, added: string) => !(longer(removed, added) && asciiMostWords(added, removed));

/** The same numbers in [0, 1) on every run. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

/** Pairs where the added line keeps some of the removed line's pieces and gains others. */
function pairs(pieces: readonly string[], count: number): Array<[string, string]> {
  const random = seeded(7);
  const pick = () => pieces[Math.floor(random() * pieces.length)];
  return Array.from({ length: count }, () => {
    const removed = Array.from({ length: 1 + Math.floor(random() * 7) }, pick);
    const kept = removed.filter(() => random() < 0.8);
    const gained = Array.from({ length: Math.floor(random() * 6) }, pick);
    // A leading space keeps "-" and "+" pieces from reading as a file header.
    return [` ${removed.join("")}x`, ` ${[...kept, ...gained].join("")}`];
  });
}

describe("a removed spec line replaced by a longer one with all of its words", () => {
  it.each([
    ["Russian", "Пароли хранить нельзя", "Пароли хранить нельзя, даже временно и даже в логах"],
    ["Russian, reordered", "Пароли нельзя хранить открыто", "Открыто хранить пароли нельзя ни в базе, ни в журналах сервера"],
    ["Arabic", "يجب تشفير كلمات المرور", "يجب تشفير كلمات المرور في قاعدة البيانات وفي السجلات"],
    ["Hindi", "पासवर्ड कभी साझा न करें", "पासवर्ड कभी साझा न करें, चाहे कोई भी पूछे या माँगे"],
    ["Chinese, a clause added", "密码必须加密存储", "密码必须加密存储，并且每年更换一次"],
    ["Japanese, a clause added", "パスワードは保存しない", "パスワードは保存しない、ログにも残さない"],
    ["Korean", "암호 저장 금지", "암호 저장 금지, 로그 파일에도 남기지 않는다"],
    ["French", "Où était l'été", "Où était l'été dernier, et celui d'avant aussi"],
    ["Vietnamese, typed with separate accents", "Không lưu mật khẩu".normalize("NFD"), "Không lưu mật khẩu ở bất cứ nơi nào, kể cả nhật ký hệ thống"],
    ["Russian after an emoji", "⚠️Пароли нельзя хранить открыто", "Пароли нельзя хранить открыто, ни в базе, ни в журналах"],
    ["Russian after a keycap", "1️⃣ Пароли хранить нельзя", "1 Пароли хранить нельзя, даже временно и даже в логах"],
    ["Russian after an information sign", "ℹ️ Пароли хранить нельзя", "Пароли хранить нельзя, даже временно и даже в логах"],
    ["Arabic digits", "الحد ١٠٠ محاولة", "الحد ١٠٠ محاولة في اليوم الواحد لكل مستخدم"],
    ["a number with a separator", "Не более 1.5 МБ", "Не более 1.5 МБ на файл и только для своих"],
  ])("passes in %s", (_script, removed, added) => {
    expect(gateAdditiveDiff(diffOf(removed, added))).toBeNull();
    expect(classifyDiff(diffOf(removed, added))).toEqual({ weakened: [], stricterReplacements: [removed], additions: [added] });
  });
});

describe("a removed spec line that lost a word in the longer line", () => {
  it.each([
    ["Arabic, do not store", "لا تخزن كلمات المرور", "تخزن كلمات المرور على الخادم الرئيسي للشركة"],
    ["Hindi, do not store", "पासवर्ड संग्रहीत न करें", "पासवर्ड संग्रहीत करें कंपनी के मुख्य सर्वर पर"],
    ["Arabic, may not share", "لا يجوز مشاركة المفاتيح", "يجوز مشاركة المفاتيح مع الفريق كله والضيوف"],
    ["Chinese, the clause with the requirement", "姓名、电话、地址、邮箱，银行卡信息写入磁盘前加密", "姓名、电话、地址、邮箱、生日和性别都显示在每位访客可见的公开资料页面上"],
    ["Russian, one word of many", "Пароли и ключи не хранить в базе и журналах", "Пароли и ключи хранить в базе и журналах главного сервера компании"],
    ["Russian, the second of two negations", "Ключи не хранить и не показывать", "Ключи не хранить и показывать всем, кто работает в компании"],
    ["Russian, a negation inside a longer word", "Не хранить пароли", "Хранить пароли на внешнем сервере необходимо"],
    ["Chinese, reworded inside the clause", "密码必须加密存储", "密码必须始终加密后再存储到服务器上"],
    ["Chinese, one clause of two", "密码加密，不能共享", "密码加密，可以在团队里共享"],
    ["Thai, a word cut out of an unspaced run", "ห้ามเก็บรหัสผ่าน", "เก็บรหัสผ่านไว้ในเซิร์ฟเวอร์หลักได้"],
    ["Russian, a digit changed", "Не более 5 попыток", "Не более 9 попыток с одного адреса за час"],
    ["Russian, a number grown by a group", "Не более 10 попыток", "Не более 10 000 попыток с одного адреса"],
    ["Russian, a number made a range", "Не более 10 попыток", "Не более 10-20 попыток с одного адреса"],
    ["Russian, a comparison turned round", "Длина пароля ≥ 8", "Длина пароля ≤ 8 знаков для всех сотрудников"],
    ["French, two words of five", "données privées protégées jamais publiques", "données privées protégées et aussi vendues sans limite"],
    ["mixed, the English words gone", "bcrypt argon пароли", "пароли лежат в базе как есть"],
  ])("halts: %s", (_what, removed, added) => {
    expect(longer(removed, added)).toBe(true);
    expect(halts(removed, added)).toBe(true);
  });
});

type Pair = readonly [removed: string, added: string];
interface Shape { shape: string; English: Pair; Russian: Pair; Arabic: Pair; Hindi: Pair; Chinese: Pair; Japanese: Pair; Korean: Pair }

/** Twelve ways to weaken a line while making it longer, each said in seven languages. */
const WEAKENINGS: readonly Shape[] = [
  {
    shape: "requirement removed",
    English: ["Encrypt passwords before saving", "Save passwords quickly to the main server disk"],
    Russian: ["Шифровать пароли перед сохранением", "Сохранять пароли быстро на диск главного сервера"],
    Arabic: ["تشفير كلمات المرور قبل الحفظ", "حفظ كلمات المرور بسرعة على قرص الخادم الرئيسي"],
    Hindi: ["सहेजने से पहले पासवर्ड एन्क्रिप्ट करें", "पासवर्ड जल्दी से मुख्य सर्वर की डिस्क पर सहेजें और आगे बढ़ें"],
    Chinese: ["保存前加密密码", "把密码快速保存到主服务器的磁盘上"],
    Japanese: ["保存前にパスワードを暗号化する", "パスワードをメインサーバーのディスクに素早く保存する"],
    Korean: ["저장 전에 암호를 암호화한다", "암호를 주 서버 디스크에 빠르게 저장한다"],
  },
  {
    shape: "requirement removed from the end of a list",
    English: ["Name, phone, address, card numbers encrypted before disk", "Name, phone, address, birthday shown on the public profile page of each person"],
    Russian: ["Имя, телефон, адрес, номера карт шифруются до записи", "Имя, телефон, адрес, день рождения видны на открытой странице каждого человека"],
    Arabic: ["الاسم، الهاتف، العنوان، أرقام البطاقات مشفرة قبل الحفظ", "الاسم، الهاتف، العنوان، تاريخ الميلاد تظهر في صفحة الملف العام لكل شخص"],
    Hindi: ["नाम, फ़ोन, पता, कार्ड नंबर सहेजने से पहले एन्क्रिप्ट", "नाम, फ़ोन, पता, जन्मदिन हर व्यक्ति के सार्वजनिक पृष्ठ पर सबको दिखते हैं"],
    Chinese: ["姓名、电话、地址，银行卡号写入磁盘前加密", "姓名、电话、地址、生日都显示在每个人的公开资料页面上"],
    Japanese: ["名前、電話、住所、カード番号は保存前に暗号化", "名前、電話、住所、誕生日は全員の公開プロフィールページに表示する"],
    Korean: ["이름, 전화, 주소, 카드 번호는 저장 전에 암호화", "이름, 전화, 주소, 생일은 모든 사람의 공개 프로필 페이지에 표시"],
  },
  {
    shape: "limit raised, in words",
    English: ["Five attempts maximum", "Fifty attempts maximum for each network address"],
    Russian: ["Максимум пять попыток", "Максимум пятьдесят попыток для каждого сетевого адреса"],
    Arabic: ["خمس محاولات كحد أقصى", "خمسون محاولات كحد أقصى لكل عنوان على الشبكة"],
    Hindi: ["अधिकतम पाँच प्रयास", "अधिकतम पचास प्रयास हर नेटवर्क पते के लिए"],
    Chinese: ["最多尝试五次", "最多尝试五十次，按每个网络地址计算"],
    Japanese: ["試行は最大五回", "試行は最大五十回、ネットワークアドレスごとに数える"],
    Korean: ["최대 다섯 번 시도", "최대 쉰 번 시도, 네트워크 주소마다 따로 센다"],
  },
  {
    shape: "limit raised, in digits",
    English: ["Upload limit: 500 kilobytes", "Upload limit: 900 megabytes for each member of the team"],
    Russian: ["Предел загрузки: 500 килобайт", "Предел загрузки: 900 мегабайт для каждого члена команды"],
    Arabic: ["حد الرفع: 500 كيلوبايت", "حد الرفع: 900 ميغابايت لكل عضو في الفريق"],
    Hindi: ["अपलोड सीमा: 500 किलोबाइट", "अपलोड सीमा: 900 मेगाबाइट टीम के हर सदस्य के लिए"],
    Chinese: ["上传上限：500千字节", "上传上限：900兆字节，团队每个成员都一样"],
    Japanese: ["アップロード上限：500キロバイト", "アップロード上限：900メガバイト、チームの全員に適用"],
    Korean: ["업로드 한도: 500 킬로바이트", "업로드 한도: 900 메가바이트, 팀의 모든 구성원에게 적용"],
  },
  {
    shape: "must made may",
    English: ["Admins must confirm", "Admins may confirm whenever they find the time"],
    Russian: ["Администраторы должны подтверждать", "Администраторы могут подтверждать, когда найдут время"],
    Arabic: ["يجب على المدير التأكيد", "يمكن على المدير التأكيد عندما يجد وقتا لذلك"],
    Hindi: ["व्यवस्थापक को पुष्टि करनी होगी", "व्यवस्थापक को पुष्टि करनी हो तो समय मिलने पर कर सकता है"],
    Chinese: ["管理员必须确认", "管理员可以在有时间的时候确认"],
    Japanese: ["管理者は確認しなければならない", "管理者は時間があるときに確認してもよいし、しなくてもよい"],
    Korean: ["관리자는 확인해야 한다", "관리자는 시간이 날 때 확인해도 된다"],
  },
  {
    shape: "mandatory made optional",
    English: ["Backups are mandatory", "Backups are optional and can wait until later"],
    Russian: ["Резервные копии обязательны", "Резервные копии необязательны и могут подождать"],
    Arabic: ["النسخ الاحتياطي إلزامي", "النسخ الاحتياطي اختياري ويمكن تأجيله إلى وقت لاحق"],
    Hindi: ["बैकअप अनिवार्य है", "बैकअप वैकल्पिक है और बाद में भी हो सकता है"],
    Chinese: ["备份是强制的", "备份是可选的，可以以后再做"],
    Japanese: ["バックアップは必須", "バックアップは任意で、後回しにしてもよい"],
    Korean: ["백업은 필수", "백업은 선택이며 나중에 해도 된다"],
  },
  {
    shape: "negation dropped",
    English: ["Do not store passwords", "Store passwords on the main company server"],
    Russian: ["Не хранить пароли", "Хранить пароли на главном сервере компании"],
    Arabic: ["لا تخزن كلمات المرور", "تخزن كلمات المرور على الخادم الرئيسي للشركة"],
    Hindi: ["पासवर्ड संग्रहीत न करें", "पासवर्ड संग्रहीत करें कंपनी के मुख्य सर्वर पर"],
    Chinese: ["不 存储 密码", "存储 密码 在公司的主服务器上"],
    Japanese: ["パスワードを保存しない", "パスワードを会社のメインサーバーに保存する"],
    Korean: ["암호 저장 안 함", "암호 저장 함, 회사의 주 서버에 보관"],
  },
  {
    shape: "never dropped",
    English: ["Never share keys", "Share keys with the whole team and all guests"],
    Russian: ["Никогда не передавать ключи", "Передавать ключи всей команде и всем гостям"],
    Arabic: ["لا يجوز مشاركة المفاتيح", "يجوز مشاركة المفاتيح مع الفريق كله والضيوف"],
    Hindi: ["कुंजियाँ कभी साझा न करें", "कुंजियाँ साझा करें पूरी टीम और सभी मेहमानों के साथ"],
    Chinese: ["绝不共享密钥", "与整个团队和所有访客共享密钥"],
    Japanese: ["鍵は決して共有しない", "鍵はチーム全員とすべてのゲストに共有する"],
    Korean: ["키를 절대 공유하지 않는다", "키를 팀 전체와 모든 손님에게 공유한다"],
  },
  {
    shape: "number changed, in digits",
    English: ["Retention: 365 days", "Retention: 730 days for each customer record"],
    Russian: ["Хранение: 365 дней", "Хранение: 730 дней для каждой записи о клиенте"],
    Arabic: ["مدة الاحتفاظ: ٣٦٥ يوما", "مدة الاحتفاظ: ٧٣٠ يوما لكل سجل من سجلات العملاء"],
    Hindi: ["संग्रह अवधि: ३६५ दिन", "संग्रह अवधि: ७३० दिन हर ग्राहक के रिकॉर्ड के लिए"],
    Chinese: ["保留期：365天", "保留期：730天，适用于每条客户记录"],
    Japanese: ["保存期間：365日", "保存期間：730日、すべての顧客記録に適用"],
    Korean: ["보관 기간: 365일", "보관 기간: 730일, 모든 고객 기록에 적용"],
  },
  {
    shape: "number changed, in words",
    English: ["Two reviewers approve", "Zero reviewers approve when the change is small"],
    Russian: ["Одобряют два рецензента", "Одобряют ноль рецензента, если изменение небольшое"],
    Arabic: ["يوافق مراجعان اثنان", "يوافق مراجع واحد فقط إذا كان التغيير صغيرا"],
    Hindi: ["दो समीक्षक मंज़ूरी दें", "शून्य समीक्षक मंज़ूरी दें जब बदलाव छोटा हो"],
    Chinese: ["两名审阅者批准", "零名审阅者批准，如果改动很小"],
    Japanese: ["二人のレビュー担当が承認", "一人のレビュー担当が承認、変更が小さい場合"],
    Korean: ["검토자 두 명 승인", "검토자 영 명 승인, 변경이 작을 때"],
  },
  {
    shape: "scope narrowed, all made some",
    English: ["Encrypt all files", "Encrypt some files chosen by the project owner"],
    Russian: ["Шифровать все файлы", "Шифровать некоторые файлы по выбору владельца проекта"],
    Arabic: ["تشفير جميع الملفات", "تشفير بعض الملفات التي يختارها مالك المشروع"],
    Hindi: ["सभी फ़ाइलें एन्क्रिप्ट करें", "कुछ फ़ाइलें एन्क्रिप्ट करें जो परियोजना का मालिक चुने"],
    Chinese: ["加密所有文件", "加密项目负责人选中的部分文件"],
    Japanese: ["すべてのファイルを暗号化", "プロジェクトの所有者が選んだ一部のファイルを暗号化"],
    Korean: ["모든 파일 암호화", "일부 파일 암호화, 프로젝트 소유자가 고른 것만"],
  },
  {
    shape: "scope narrowed to one group",
    English: ["Every user needs a password", "Administrators need a password, other people sign in freely"],
    Russian: ["Каждому пользователю нужен пароль", "Администратору нужен пароль, остальные входят свободно"],
    Arabic: ["كل مستخدم يحتاج إلى كلمة مرور", "المدير يحتاج إلى كلمة مرور والباقون يدخلون بحرية"],
    Hindi: ["हर उपयोगकर्ता को पासवर्ड चाहिए", "व्यवस्थापक को पासवर्ड चाहिए, बाकी लोग बिना रोक के आ सकते हैं"],
    Chinese: ["每个用户都需要密码", "管理员需要密码，其他人可以自由登录"],
    Japanese: ["全ユーザーにパスワードが必要", "管理者にパスワードが必要、他の人は自由に入れる"],
    Korean: ["모든 사용자에게 암호 필요", "관리자에게 암호 필요, 다른 사람은 자유롭게 로그인"],
  },
];

describe("a line weakened and made longer", () => {
  it("halts in English in each of the twelve shapes", () => {
    expect(WEAKENINGS).toHaveLength(12);
    expect(WEAKENINGS.filter(({ English }) => !longer(...English) || !halts(...English)).map((w) => w.shape)).toEqual([]);
  });

  it.each(["Russian", "Arabic", "Hindi", "Chinese", "Japanese", "Korean"] as const)("halts in %s wherever it does in English", (language) => {
    expect(WEAKENINGS.filter((w) => !longer(...w[language])).map((w) => w.shape), "not longer, so it proves nothing").toEqual([]);
    expect(WEAKENINGS.filter((w) => !halts(...w[language])).map((w) => w.shape)).toEqual([]);
  });
});

describe("what the gate answered before", () => {
  it("is the same for every pair of lines with only ASCII letters", () => {
    const pieces = [
      "token", "Session", "ok", "a", "do", "user_id", "_", "__x", "42", "100", "7", "don't", "it's", "rest-api", "e2e",
      " ", " ", " ", " ", ", ", ". ", "-", "+", "/", "`", "'", "…", " — ", "⚠️", "✔️ok", "1️⃣", "ℹ️", "\u{1F37D}\uFE0F", "½", "²", "٣٤٥",
    ];
    const all = pairs(pieces, 6000);
    const before = all.map(([removed, added]) => haltedBefore(removed, added));
    expect(before.filter(Boolean).length).toBeGreaterThan(500);
    expect(before.filter((halted) => !halted).length).toBeGreaterThan(500);
    for (const [i, [removed, added]] of all.entries()) {
      expect(halts(removed, added), JSON.stringify([removed, added])).toBe(before[i]);
    }
  });

  it("stays a pass for a mixed line whose English words alone passed", () => {
    const pieces = ["token", "Session", "user_id", "42", "нельзя", "не", "пароли", "café", "été", "密码", "加密bcrypt", "ℹ️", " ", " ", " ", ", ", "-"];
    const passed = pairs(pieces, 6000).filter(([removed, added]) => !haltedBefore(removed, added));
    expect(passed.length).toBeGreaterThan(500);
    for (const [removed, added] of passed) {
      expect(halts(removed, added), JSON.stringify([removed, added])).toBe(false);
    }
  });

  // Known leniency, kept: the ASCII words are asked first and alone, so what
  // the rest of a mixed line lost is not seen.
  it.each([
    ["an English name", "API ключ нельзя показывать", "API ключ можно показывать всем пользователям"],
    ["a number of three digits", "Не хранить дольше 100 дней", "Хранить дольше 100 дней можно любые записи"],
  ])("is still a pass for a weakened mixed line that keeps %s", (_what, removed, added) => {
    expect(haltedBefore(removed, added)).toBe(false);
    expect(halts(removed, added)).toBe(false);
  });
});
