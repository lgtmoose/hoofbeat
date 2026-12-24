# frozen_string_literal: true

# Sends to the real Hoofbeat server of this repo and reads it back. Needs Node 24 and `pnpm install`.
require "tmpdir"
require_relative "helper"

class Shop
  def total = raise(ArgumentError, "no price for #{rand}")
  def refund = raise(ArgumentError, "no payment for #{rand}")
end

class ConformanceTest < Minitest::Test
  ROOT = File.expand_path("../../..", __dir__)

  def setup
    @folder = Dir.mktmpdir
    @port = TCPServer.open("127.0.0.1", 0) { |server| server.addr[1] }
    env = { "PORT" => @port.to_s, "HOOFBEAT_DATA" => @folder, "HOOFBEAT_TOKEN" => "conformance-token" }
    @output, output = IO.pipe
    @server = spawn(env, "node", "server/src/main.ts", chdir: ROOT, out: output, err: output)
    output.close
    dsn = @output.each_line.lazy.filter_map { |line| line[/^HOOFBEAT_DSN=(\S+)/, 1] }.first
    Hoofbeat.init(dsn: dsn, env: "ci", release: "1.2.3", service: "shop", uncaught: false)
  end

  def teardown
    Process.kill("TERM", @server)
    Process.wait(@server)
    FileUtils.rm_rf(@folder)
  end

  def api(path)
    headers = { "authorization" => "Bearer conformance-token" }
    JSON.parse(Net::HTTP.get(URI("http://127.0.0.1:#{@port}/api/v1/#{path}"), headers))
  end

  # Events can be searched about a second after they were stored.
  def events(kind, count)
    100.times do
      found = api("events?kind=#{kind}")["events"]
      return found if found.size >= count

      sleep 0.1
    end
    flunk "There aren't #{count} events of the kind #{kind}"
  end

  def test_what_was_sent_can_be_read_back
    silent = capture_io do
      settings = { schedule: "0 2 * * *", timezone: "Europe/Amsterdam", grace: 60, rules: "rows >= 1" }
      Hoofbeat.beat("good", **settings, numbers: ->(rows) { { rows: rows } }) { 1 }
      assert_raises(IOError) { Hoofbeat.beat("bad") { raise IOError, "no disk" } }
      2.times { Shop.new.total rescue Hoofbeat.capture($!, "order.id" => 7) }
      Shop.new.refund rescue Hoofbeat.capture($!)
      Hoofbeat.flush
    end
    assert_equal ["", ""], silent

    jobs = api("jobs")["jobs"].to_h { |job| [job["name"], job] }
    assert_equal %w[ok failing], [jobs["good"]["state"]["status"], jobs["bad"]["state"]["status"]]
    config = jobs["good"]["config"]
    assert_equal ["0 2 * * *", "Europe/Amsterdam", 60, "rows >= 1"], config.values_at("schedule", "timezone", "grace", "rules")

    pings = events("ping", 4).reverse
    assert_equal ["run good", "ok good", "run bad", "fail bad"], pings.map { |e| "#{e['level']} #{e['type']}" }

    assert_equal 1, pings[1]["data"]["rows"]

    events = events("error", 4)
    assert_equal [%w[ci shop 1.2.3]], events.map { |e| e.values_at("env", "service", "release") }.uniq
    failed = events.find { |e| e["type"] == "IOError" }
    assert_equal ["no disk", "bad"], [failed["message"], failed["data"]["attributes"]["hoofbeat.job"]]
    assert_equal pings.last["data"]["run"], failed["data"]["attributes"]["hoofbeat.run"]
    assert_equal 2, (events.count { |e| e["data"]["attributes"]["order.id"] == "7" })

    # The same error twice is one issue, and another error is another.
    issues = api("issues")["issues"].map { |issue| [issue["place"][/total|refund|block/], issue["count"]] }
    assert_equal [["block", 1], ["refund", 1], ["total", 2]], issues.sort
  end
end
