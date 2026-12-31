import assert from "node:assert/strict";
import { test } from "node:test";
import { redactor } from "../src/redact.ts";

const { text, clean } = redactor("salt");
// Made up, and put together here so that no scanner takes them for real ones.
const fake = (prefix: string, length = 36) => prefix + "a1B2c3D4".repeat(10).slice(0, length);

test("secrets in text are removed, and the text around them stays", () => {
  const cases: [string, string][] = [
    [`push failed for ${fake("ghp_")}, retry`, "push failed for [key removed], retry"],
    [`lost ${fake("hoof_")}`, "lost [key removed]"],
    [`Stripe: ${fake("sk_li" + "ve_")}`, "Stripe: [key removed]"],
    [`AWS ${"AKIA" + "ABCDEFGH12345678"}`, "AWS [key removed]"],
    [`Authorization: Bearer ${fake("")}`, "Authorization: [header removed]"],
    [`sent Bearer ${fake("")}`, "sent Bearer [authorization removed]"],
    [
      "connect postgres://app:hunter2@db:5432/x",
      "connect postgres://app:[password removed]@db:5432/x",
    ],
    ["login?user=1&password=hunter2&x=1", "login?user=1&password=[secret removed]&x=1"],
    [`{"api_key": "hunter22"}`, `{"api_key": "[secret removed]"}`],
    [`{"db_password":"hunter22"}`, `{"db_password":"[secret removed]"}`],
    ["mysql --password hunter22 -h db", "mysql --password [secret removed] -h db"],
    ["card 4242 4242 4242 4242 declined", "card [card number removed] declined"],
    [`{"password":"Tr0ub4dor&3xyz","a":1}`, `{"password":"[secret removed]","a":1}`],
    [`{"password":"a&b(cd\\"efgh"}`, `{"password":"[secret removed]"}`],
    [
      `"{\\"password\\":\\"a;bcd;e\\",\\"a\\":1}"`,
      `"{\\"password\\":\\"[secret removed]\\",\\"a\\":1}"`,
    ],
    ["{ cookie: 'sid=abc; b=1', a: 1 }", "{ cookie: '[secret removed]', a: 1 }"],
    ["> Set-Cookie: sid=abc; b=1\n> Host: x", "> Set-Cookie: [header removed]\n> Host: x"],
    [`{"cookie":"${"ab; ".repeat(2000)}"}`, `{"cookie":"[secret removed]"}`],
    ["{ 'set-cookie': [ 'a=bcd', 'e=f' ] }", "{ 'set-cookie': [secret removed] }"],
    ["{'password': b'hunter22'}", "{'password': b'[secret removed]'}"],
    ["User Id=app;Pwd=hunter22;x", "User Id=app;Pwd=[secret removed];x"],
    ["DB_PASS=ab&c(d,e", "DB_PASS=[secret removed]"],
    ["A=1\nexport DB_PWD=hunter22\nB=2", "A=1\nexport DB_PWD=[secret removed]\nB=2"],
    ["{ user: 'me', smtpPass: 'hunter22' }", "{ user: 'me', smtpPass: '[secret removed]' }"],
    ["using password=abcd(hunter2 now", "using password=[secret removed] now"],
    [`{"password"=>"hunter22", :a=>1}`, `{"password"=>"[secret removed]", :a=>1}`],
    ["    [password] => hunter22", "    [password] => [secret removed]"],
    ["password:   hunter22", "password:   [secret removed]"],
    ["refused 2001:db8:85a3:1::8a2e:7334: x", "refused 2001:db8:85a3::: x"],
    ["from [2001:db8::9]:443", "from [2001:db8::]:443"],
    [`{"cvv":"123","pin": 1234}`, `{"cvv":"[secret removed]","pin": [secret removed]}`],
    ["SECRET_KEY=abcdefgh", "SECRET_KEY=[secret removed]"],
    ["378282246310005", "[card number removed]"],
    ["refused by 203.0.113.9.", "refused by 203.0.113.0."],
    ["from 203.0.113.77 port 22", "from 203.0.113.0 port 22"],
    [
      "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\nnext",
      "[private key removed]\nnext",
    ],
  ];
  for (const [input, expected] of cases) assert.equal(text(input), expected);
});

test("ordinary text is left alone", () => {
  for (const input of [
    "Unexpected token < in JSON at position 0",
    "Invalid token",
    "token expired after 3600 seconds",
    "The secret is missing",
    "Password must be longer",
    "PWD=/home/app OLDPWD=/tmp",
    "bypass: enabled",
    "SecretManager: not found",
    "#0 App\\AccessToken::create() at Cookie::get()",
    `Expected "pin" to be set`,
    "TypeError: token.split is not a function",
    "at Token.parse (/app/token.js:1:2)",
    "tests pass: 12",
    "sessions=5",
    "2026-12-23T10:00:00Z",
    "Compass: north",
    "Foo::Bar at 12:34:56",
    "order 1234567890123456 not found",
    "Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36",
    "version 1.2.3",
    "at priceOrder (/app/src/order.ts:42:17)",
    "took 1734950000000 ms",
    "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
    "@hoofbeat/server@1.0.0",
  ])
    assert.equal(text(input), input);
});

test("an email address becomes a code that is the same every time", () => {
  const first = text("sent to Sam@example.com");
  assert.match(first, /^sent to \[email [0-9a-f]{10}\]$/);
  assert.equal(text("sent to sam@example.com"), first);
  assert.equal(text("/?email=sam%40example.com&a=1"), `/?email=${first.slice(8)}&a=1`);
  assert.notEqual(text("sent to kim@example.com"), first);
  assert.notEqual(redactor("other").text("sent to sam@example.com"), first);
});

test("fields are removed by name, at any depth", () => {
  assert.deepEqual(
    clean({
      request: {
        headers: [
          ["Cookie", "a=1"],
          ["Accept", "text/html"],
        ],
        env: { DB_PASSWORD: "x", REMOTE_ADDR: "2001:db8:1:2::9" },
      },
      accessToken: { value: "x" },
      smtp_pass: "x",
      tokens: 512,
      total_tokens: 12,
      author: "Kim",
      words: ["spinner", "session_count", "auth_method"].map((name) => ({ [name]: "x" })),
      empty: { password: "" },
      numbers: { cvv: 123, card: 4242424242424242, time: 1734950000000, auth: true },
    }),
    {
      request: {
        headers: [
          ["Cookie", "[Cookie removed]"],
          ["Accept", "text/html"],
        ],
        env: { DB_PASSWORD: "[DB_PASSWORD removed]", REMOTE_ADDR: "2001:db8:1::" },
      },
      accessToken: "[accessToken removed]",
      smtp_pass: "[smtp_pass removed]",
      tokens: 512,
      total_tokens: 12,
      author: "Kim",
      words: [{ spinner: "x" }, { session_count: "x" }, { auth_method: "x" }],
      empty: { password: "" },
      numbers: {
        cvv: "[cvv removed]",
        card: "[card number removed]",
        time: 1734950000000,
        auth: true,
      },
    },
  );
  const own = redactor("salt", { remove: ["Room-Number"], keep: ["csrf"] });
  assert.deepEqual(own.clean({ room_number: 12, csrf: "kept" }), {
    room_number: "[room_number removed]",
    csrf: "kept",
  });
  assert.deepEqual(
    clean({
      argv: ["job.py", "--password", "hunter22", "--name", "x"],
      raw: ["Host", "x", "Cookie", "a=1", "X-Api-Key", "abc", "Accept", "*"],
      joined: ["job.py", "--password=hunter22", "run"],
      env: ["DB_PASSWORD=hunter22", "PORT=80"],
      missing: ["name", "password", "email"],
    }),
    {
      argv: ["job.py", "--password", "[--password removed]", "--name", "x"],
      raw: "Host,x,Cookie,[Cookie removed],X-Api-Key,[X-Api-Key removed],Accept,*".split(","),
      joined: ["job.py", "--password=[secret removed]", "run"],
      env: ["DB_PASSWORD=[secret removed]", "PORT=80"],
      missing: ["name", "password", "email"],
    },
  );
  // A trailing comma in a setting
  const empty = redactor("salt", { remove: [""], keep: ["", " "] });
  assert.deepEqual(empty.clean({ a: 1, pin: "1234" }), { a: 1, pin: "[pin removed]" });
});

test("a hostile text or depth doesn't hold up the server", () => {
  const started = performance.now();
  for (const part of [
    "a",
    "a@",
    "a.",
    "1 ",
    "1.",
    "password",
    "password ",
    "x://a:",
    "x://a:b@",
    "x://a@b:",
    "eyJa",
    "-eyJa",
    "token: [",
    "pwd=",
    "-----BEGIN PRIVATE KEY-----",
    "Bearer ",
    "-",
    '"token":',
    '"token":"',
    "token='\\",
    "cookie:",
  ])
    text(part.repeat(200_000 / part.length));
  assert.ok(performance.now() - started < 3000, `${performance.now() - started} ms`);
  const long = `"token":"${"a".repeat(5_000_000)}"`;
  assert.equal(text(long), '"token":"[secret removed]"');
  let deep: unknown = "end";
  for (let i = 0; i < 100_000; i++) deep = [deep];
  assert.match(JSON.stringify(clean(deep)), /too deep/);
});

test("a password or card code in a pair is removed, also as a number or in a list", () => {
  for (const [name, value] of [
    ["password", "Hunter2"],
    ["password", ["Hunter2"]],
    ["cvv", 123],
  ] as const)
    assert.deepEqual(clean({ form: [[name, value]] }), { form: [[name, `[${name} removed]`]] });
  for (const pair of [
    ["size", 42],
    ["colour", ["red", "blue"]],
    ["[auth]", "wrong tenant"],
    ["session", { user: 5 }],
    ["auth", 401],
    ["invalid_token", 401],
    ["invalid_password", 401],
    ["pass", 12],
  ])
    assert.deepEqual(clean([pair, pair]), [pair, pair]);
  assert.deepEqual(clean(["X-Api-Key", { value: 1 }]), ["X-Api-Key", "[X-Api-Key removed]"]);
});

test("a pair follows the names to remove and to keep", () => {
  const own = redactor("salt", { remove: ["room"], keep: ["cvv", "set-cookie"] });
  assert.deepEqual(own.clean(["room", 12]), ["room", "[room removed]"]);
  for (const pair of [
    ["cvv", 123],
    ["set-cookie", ["session_id=abcdef"]],
  ])
    assert.deepEqual(own.clean(pair), pair);
});

test("a password with an @ in an address is removed, and nothing after it", () => {
  assert.equal(
    text("postgres://app:p@ss@w0rd@db.internal/x failed"),
    "postgres://app:[password removed]@db.internal/x failed",
  );
  assert.equal(
    text("https://ci:Hunter2@one.example?email=joe@mail"),
    "https://ci:[password removed]@one.example?email=joe@mail",
  );
  assert.match(text('{"repo":"ssh://git@github.com:22","by":"a@b"}'), /:22","by":"a@b"\}$/);
  assert.equal(
    text("[https://ci:Hunter2@one.example][joe@mail]"),
    "[https://ci:[password removed]@one.example][joe@mail]",
  );
  for (const next of ["。joe@mail", ":joe@mail", "?email=joe@mail"])
    assert.equal(
      text(`https://ci:Hunter2@one.example${next}`),
      `https://ci:[password removed]@one.example${next}`,
    );
  const two = '["https://a:Hunter2@one.example","mailto:@two"]';
  assert.equal(text(two), two.replace("Hunter2", "[password removed]"));
});

test("a list with a very long name doesn't hold up the server", () => {
  // The time of the processor, as another program can hold up this one.
  const took = (sent: object) => {
    const before = process.threadCpuUsage();
    assert.ok(clean(sent));
    const { user, system } = process.threadCpuUsage(before);
    return user + system;
  };
  const shapes: Record<string, (length: number) => object> = {
    items: (n) => ({ ["k".repeat(n)]: Array.from({ length: n / 10 }, () => 1) }),
    csrf: (n) => ({ [`a${"[b]".repeat(n / 5)}[${"csrf".repeat(n / 5)}]`]: 1 }),
    pin: (n) => ({ [`a${"[pin]".repeat(n / 5)}[${"k".repeat(n)}]`]: 1 }),
    pass: (n) => ({ [`a${"[pass]".repeat(n / 5)}[${"k".repeat(n)}]`]: 1 }),
  };
  // One that is 8 times as long takes about 8 times as long, and not 64 times. This time is counted in
  // steps of some milliseconds, so a short one can be 0.
  for (const [name, shape] of Object.entries(shapes)) {
    const least = (length: number) =>
      Math.min(...Array.from({ length: 3 }, () => took(shape(length))));
    const [short, long] = [least(10_000), least(80_000)];
    assert.ok(long < 24 * short + 100_000, `${name}: ${short} and ${long} µs`);
  }
  const long = "k".repeat(1_000_000);
  const items = Array.from({ length: 100_000 }, () => 1);
  assert.deepEqual(clean({ [long]: items }), { [long]: items });
  // It is still a secret.
  for (const name of [`${long}_password`, `password_${long}`, `${long}_password_${long}`])
    assert.doesNotMatch(JSON.stringify(clean({ [name]: ["Hunter2"] })), /Hunter2/);
});

test("a secret is removed in every common way of printing it", () => {
  const secret = "Hunter2Secret";
  const lines = [
    `password: ${secret}`,
    `Password = '${secret}'`,
    `PGPASSWORD=${secret} psql`,
    `MYSQL_PWD=${secret} mysql`,
    `--password=${secret}`,
    `--db-password ${secret}`,
    `curl -u admin:${secret} https://x`,
    `https://u:${secret}@h/x`,
    `mongodb+srv://u:${secret}@h/x`,
    `redis://:${secret}@h:6379`,
    `Authorization: Basic ${secret}`,
    `authorization: '${secret}'`,
    `X-Api-Key: ${secret}`,
    `x-auth-token: ${secret}`,
    `"apiKey":"${secret}"`,
    `client_secret=${secret}&grant=x`,
    `{ password: '${secret}' }`,
    `{:password=>"${secret}"}`,
    `password=>${secret}`,
    `'password' => '${secret}'`,
    `[password] => ${secret}`,
    `password=${secret}`,
    `Config(password='${secret}', host='x')`,
    `Config{Password:"${secret}"}`,
    `{Password:${secret} Host:x}`,
    `password: "${secret}"`,
    `<password>${secret}</password>`,
    `"access_token": "${secret}"`,
    `refresh_token=${secret}`,
    `Set-Cookie: sid=${secret}; Path=/`,
    `< set-cookie: sid=${secret}`,
    `Cookie=[sid=${secret}]`,
    `secretAccessKey: '${secret}'`,
    `aws_secret_access_key = ${secret}`,
    `Server=x;User=y;Password=${secret};`,
    `PASSWORD="${secret}"`,
    `export TOKEN=${secret}`,
    `JWT_SECRET=${secret}`,
    `SECRET_KEY_BASE=${secret}`,
    `ENCRYPTION_KEY=${secret}`,
    `"password": ["${secret}"]`,
    `DATABASE_PASSWORD: ${secret}`,
    `passwordHash: '${secret}'`,
    `"secretKey" : "${secret}"`,
    `sessionid=${secret}`,
    `session_id: '${secret}'`,
  ];
  lines.push(
    `{"password"=>"x", "password_confirmation"=>"${secret}"}`,
    `password1=${secret}&password2=${secret}`,
    `DB_PASSWORD_PROD: ${secret}`,
    `{"auth":"${secret}","jwt": "${secret}"}`,
    `CREATE USER app WITH PASSWORD '${secret}'`,
    `ALTER USER app IDENTIFIED BY '${secret}'`,
    `[{"name": "DB_PASSWORD", "value": "${secret}"}]`,
    `[{ name: 'DB_PASSWORD', value: '${secret}' }]`,
    `{"value":"${secret}","name":"DB_PASSWORD"}`,
    `- name: DB_PASSWORD\n  value: ${secret}`,
    `<add key="DbPassword" value="${secret}"/>`,
    `{ SecretString: '${secret}' }`,
    `secretValue=${secret}`,
    `AccountName=x;AccountKey=${secret}==;EndpointSuffix=y`,
    `RAILS_MASTER_KEY=${secret}`,
    `-----BEGIN PGP PRIVATE KEY BLOCK-----\n${secret}\n-----END PGP PRIVATE KEY BLOCK-----`,
  );
  assert.doesNotMatch(
    JSON.stringify(
      clean({ env: [{ name: "DB_PASSWORD", value: secret }], x: { Name: "token", Value: secret } }),
    ),
    /Hunter2Secret/,
  );
  for (const line of lines) assert.doesNotMatch(text(line), /Hunter2Secret/);
  const names = [
    "password",
    "dbPassword",
    "DB_PASS",
    "smtpPass",
    "pwd",
    "DB_PWD",
    "PGPASSWORD",
    "passcode",
    "apiKey",
    "x-api-key",
    "api_token",
    "X-Auth-Token",
    "authToken",
    "access_tokens",
    "bearer",
    "otp",
    "Authorization",
    "Proxy-Authorization",
    "cookie",
    "set-cookie",
    "sessionId",
    "PHPSESSID",
    "connect.sid",
    "client_secret",
    "private_key",
    "encryption_key",
    "SECRET_KEY_BASE",
    "credentials",
    "http.request.header.authorization",
    "http.request.header.cookie",
    "x-csrf-token",
    "cardCvc",
    "cvv2",
    "securityCode",
    "user_ssn",
    "social_security_number",
    "userPin",
    "otpCode",
    "basic_auth",
    "session_key",
    "ssh_key",
    "auth_key",
    "totp",
    "pincode",
    "one_time_code",
    "sharedKey",
    "licenseKey",
    "token_value",
    "session_tokens",
    "mysqlpass",
    "cardcvc",
    "db_pw",
    "pwd_hash",
    "token_hash",
    "auth_code",
    "stripe_key",
    "webhook_key",
    "service_role_key",
    "recovery_codes",
    "auth_header",
  ];
  for (const name of names)
    assert.doesNotMatch(JSON.stringify(clean({ [name]: secret })), /Hunter2Secret/, name);
});

test("names that look the same afterwards keep their values", () => {
  const { clean } = redactor("salt");
  assert.deepEqual(clean({ "10.0.0.1": "ok", "10.0.0.2": "timeout" }), {
    "10.0.0.0": "ok",
    "10.0.0.0 (2)": "timeout",
  });
});

test("a name that is secret in structured data is secret in name=value too", () => {
  const { text } = redactor("salt", { remove: ["room"], keep: ["hmac_key"] });
  assert.equal(
    text(`auth_code=abc ssh_key="abc" room=12 hmac_key=123 page=2 a.stripe_key=x`),
    `auth_code=[secret removed] ssh_key="[secret removed]" room=[secret removed] hmac_key=123 page=2 a.stripe_key=[secret removed]`,
  );
  for (const line of [
    "auth=timeout session=abc,error=timeout",
    "exit=1 pass=12 fail=3 pin=4",
    "done unit_pass=12 db_auth=timeout",
    "failed pwd=/srv/app INIT_PWD=/app",
  ])
    assert.equal(text(line), line);
  assert.equal(text("ssh_key=abc,error=timeout"), "ssh_key=[secret removed],error=timeout");
  assert.equal(
    text(String.raw`ssh_key=abc\nerror: disk full`),
    String.raw`ssh_key=[secret removed]\nerror: disk full`,
  );
  assert.equal(
    text(String.raw`{"log":"ssh_key=\"abc\" failed"}`),
    String.raw`{"log":"ssh_key=\"[secret removed]\" failed"}`,
  );
  assert.equal(
    text("at total (https://shop.example/cart?csrf=abc123:12:7)"),
    "at total (https://shop.example/cart?csrf=[secret removed]:12:7)",
  );
  for (const value of [
    "[abc123]",
    "1234|5678|9012",
    "ab:12:34:56:78",
    "ab)cdefgh",
    "|abcdef",
    "a\\bc",
  ])
    for (const name of ["ssh_key", "db_pw", "customer_ssn", "otp_code", "user_jwt"])
      assert.equal(text(`${name}=${value} x`), `${name}=[secret removed] x`);
  assert.equal(text("ssh_key=abc|error=timeout"), "ssh_key=[secret removed]|error=timeout");
  assert.match(text("ssh_key=me@example.com x"), /^ssh_key=\[email \w{10}\] x$/);
  assert.equal(text("room=4111 1111 1111 1111 no"), "room=[card number removed] no");
  const begin = Date.now();
  for (const part of ["a", "a=", "pin", "ssh_key=x ", "ssh_key=1:1", "=", "a.-", 'pin="'])
    text(part.repeat(300_000));
  assert.ok(Date.now() - begin < 5000);
});

test("names with brackets, as forms have them, count by the word in them", () => {
  const secret = "Hunter2Secret";
  const names = ["user[password]", "user[sid]", "token[0]", "user[cards][1][cvv]", "user[pin][]"];
  for (const plain of names)
    for (const name of [plain, encodeURIComponent(plain)])
      for (const value of [{ [name]: secret }, [name, secret], { name, value: secret }])
        assert.doesNotMatch(JSON.stringify(clean(value)), /Hunter2/, name);
  for (const line of [
    "user[password]=",
    "user%5Bssh_key%5D=",
    "token[0]=",
    "session[id]=",
    "u%5Bpass%5D=",
  ])
    assert.equal(text(`${line}${secret}&a=1`), `${line}[secret removed]&a=1`);
  // A secret in what isn't one itself
  for (const line of [
    "to[url]=https://x.example/?csrf=",
    "argv[2]=--ssh-key=",
    "a[b]=c,a[ssh_key]=",
  ])
    assert.equal(text(`${line}abc123`), `${line}[secret removed]`);
  for (const line of [
    `{"user[password]":"${secret}"}`,
    `{ 'user[password]': '${secret}' }`,
    `{"name":"user[account][password]","value":"${secret}"}`,
    `access_tokens=abc123,${"k".repeat(60)}${secret}=&a=1`,
    JSON.stringify(clean({ "pass[pass1]": secret, "password[again]": secret })),
  ])
    assert.doesNotMatch(text(line), /Hunter2/);
  const pair = ["user[password]", "[user password removed]"];
  assert.deepEqual(clean(["user[password]", secret]), pair);
  const kept = { "user[name]": "Kim", "tokens[used]": 12 };
  assert.deepEqual(clean(kept), kept);
  assert.deepEqual(clean(Object.entries(kept)), Object.entries(kept));
  for (const line of ["user[name]=Kim&list%5B0%5D=2", "results[pass]=12 checks[auth]=timeout"])
    assert.equal(text(line), line);
});

test("what is set for a whole name with brackets counts more than its word", () => {
  const own = redactor("salt", { remove: ["room", "guest[pin]"], keep: ["pin", "form[room]"] });
  assert.deepEqual(own.clean({ "a[room]": 1, "guest[pin]": 2, "a[pin]": 3, "form[room]": 4 }), {
    "a[room]": "[a room removed]",
    "guest[pin]": "[guest pin removed]",
    "a[pin]": 3,
    "form[room]": 4,
  });
  assert.equal(
    own.text("form[room]=4 form%5Broom%5D=4 guest%5Bpin%5D=12"),
    "form[room]=4 form%5Broom%5D=4 guest%5Bpin%5D=[secret removed]",
  );
  const key = redactor("salt", { keep: ["key"] }).clean({ "api[key]": "Hunter2" });
  assert.doesNotMatch(JSON.stringify(key), /Hunter2/);
  const auth = "auth_header=/login?csrf=abc123";
  assert.equal(redactor("salt", { keep: ["auth_header"] }).text(auth), auth);
  const first = redactor("salt", { keep: ["pin"], remove: ["pin[0]"] });
  assert.deepEqual(first.clean({ "pin[0]": 1, "pin[1]": 2 }), {
    "pin[0]": "[pin 0 removed]",
    "pin[1]": 2,
  });
  assert.equal(own.text("password[pin]=Hunter2"), "password[pin]=[secret removed]");
  const encoded = redactor("salt", { remove: ["guest%5Broom%5D", "address"] });
  assert.equal(encoded.text("guest%5Broom%5D=12"), "guest%5Broom%5D=[secret removed]");
  assert.equal(encoded.text("user[address][zip]=12"), "user[address][zip]=[secret removed]");
  const field = { name: "csrf", value: "joe@corp.example" };
  assert.deepEqual(redactor("salt", { keep: ["csrf"] }).clean(field), field);
  const both = redactor("salt", { keep: ["form"] }).clean({
    key: "form",
    name: "password",
    value: "Hunter2",
  });
  assert.doesNotMatch(JSON.stringify(both), /Hunter2/);
  const session = redactor("salt", { keep: ["session"] });
  assert.deepEqual(session.clean({ "session[user]": "Kim" }), { "session[user]": "Kim" });
  for (const name of ["otp[code]", "totp[code]", "user_session[id]", "user[pin][confirmation]"])
    assert.doesNotMatch(JSON.stringify(clean({ [name]: "Hunter2" })), /Hunter2/);
  assert.doesNotMatch(text('{"value":"Hunter2","name":"user[password]"}'), /Hunter2/);
  for (const name of [
    "api[key]",
    "user_api[keys]",
    "a[0][api][key][1]",
    "myApi[key1]",
    "one_time[code]",
    "otp[code]",
    "otp_2",
  ])
    assert.doesNotMatch(text(`${name}=Hunter2`), /Hunter2/);
  const only = redactor("salt", { keep: ["token"] });
  assert.deepEqual(only.clean({ "valid[token]": "x" }), { "valid[token]": "x" });
  assert.equal(text("token[limit]=4096"), "token[limit]=4096");
  const group = {
    "session[0][id]": 5,
    "token[limit]": 4096,
    "dsn[host]": "db",
    "session[locale]": "en",
    "auth[method]": "form",
    "pass[passenger]": "Kim",
    "user_session[id_type]": 2,
  };
  assert.deepEqual(clean(group), group);
  assert.match(JSON.stringify(clean({ "session[email]": "joe@corp.example" })), /\[email/);
  assert.match(JSON.stringify(session.clean({ "session[by]": "joe@corp.example" })), /\[email/);
  assert.doesNotMatch(JSON.stringify(session.clean({ "session[id]": "Hunter2" })), /Hunter2/);
  assert.deepEqual(own.clean({ "form[room][0]": 4, "guest[pin][0]": 5 }), {
    "form[room][0]": 4,
    "guest[pin][0]": "[guest pin 0 removed]",
  });
  const numbered = redactor("salt", { remove: ["a", " b[0][c]"], keep: ["token[0]", "csrf"] });
  assert.deepEqual(numbered.clean({ "token[0]": "x", token: "y", "b[0][c]": 1 }), {
    "token[0]": "x",
    token: "[token removed]",
    "b[0][c]": "[b 0 c removed]",
  });
  const deep = JSON.stringify(numbered.clean({ "csrf[api][key]": "Hunter2" }));
  assert.doesNotMatch(deep, /Hunter2/);
  // The word is fine, but not what it is in.
  assert.doesNotMatch(JSON.stringify(own.clean({ "password[pin]": "Hunter2" })), /Hunter2/);
});

test("a cookie or passphrase in a pair with a list is removed, and a message isn't", () => {
  for (const pair of [
    ["set-cookie", ["sid=Hunter2; Path=/"]],
    ["passphrase", ["correct horse Hunter2"]],
    ["user[password]", ["Hunter2"]],
  ])
    assert.doesNotMatch(JSON.stringify(clean([pair])), /Hunter2/);
  for (const pair of [
    ["access_token", ["ERR_REQUIRED"]],
    ["access_token", null],
    ["invalid_token", { path: "/login", status: 401 }],
  ])
    assert.deepEqual(clean([pair]), [pair]);
});

test("a password in an address may hold what should have been encoded", () => {
  for (const [user, password] of [
    ["app", "@bcdef"],
    ["app", "p@@ssw0rd"],
    ["app", "k".repeat(2500)],
  ])
    assert.equal(
      text(`smtp://${user}:${password}@mail.example/x failed`),
      `smtp://${user}:[password removed]@mail.example/x failed`,
    );
  for (const line of [
    "https://shop.example:8080/users/joe@mail",
    "http://localhost:3000?next=/u/joe@mail",
    "http://[::1]:5173/node_modules/react@18.2.0/index.js",
    "ssh://git@host:22/x@y",
    "ssh://git@host:22,joe@mail",
    "https://osv.example?purl=pkg:npm/lodash@4.17.21",
    "repo:ssh://git@host,by:joe@mail",
    "http://localhost:$PORT/node_modules/react@18.2.0/index.js",
    "git+ssh://git@host:repo@v1",
    "redis://cache:6379/0?by=joe@mail",
    "redis://[::1]:6379/0?by=joe@mail",
    "ssh://git@host:22|by=joe@mail",
    "[ssh://git@host:22][joe@mail]",
    `https://login.example?scope=read:user&state=${"x".repeat(300)}&by=joe@mail`,
    `http://[::1]:5173?state=${"x".repeat(300)}&by=joe@mail`,
    `{"value":"1234","name":"usage[tokens]"}`,
    `<input value="Kimmy" name="booking[passenger]">`,
    "valid[tokens]=1234 account[keywords]=shoes",
    `http://localhost:3000?state=${"x".repeat(300)}&by=joe@mail`,
    "git+ssh://git@host:org/repo@v1",
    "https://ci@build:8080 by @joe",
    `{"url":"http://api:8080","path":"${"x".repeat(300)}","by":"@joe"}`,
  ])
    assert.equal(text(line), line);
  for (const next of [":5432,joe@mail", ":5432/x?by=joe@mail", "?email=joe@mail", ":joe@mail"])
    assert.equal(text(`pg://a:Hunter2@db${next}`), `pg://a:[password removed]@db${next}`);
  const started = performance.now();
  for (const part of ["x://a:@", "x://a@b:c", "x://a:b/c", "x://:", "a[a]", "a%5Ba%5D", "://a:@a#"])
    text(part.repeat(200_000 / part.length));
  assert.ok(performance.now() - started < 3000, `${performance.now() - started} ms`);
});
