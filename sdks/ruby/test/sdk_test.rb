# frozen_string_literal: true

require_relative "helper"

class SdkTest < Minitest::Test
  def setup
    @server = Receiver.new
    Hoofbeat.init(dsn: @server.dsn, env: "test", uncaught: false)
    Hoofbeat.instance_variable_set(:@warned, false)
  end

  # Runs a program of its own, as uncaught errors end it.
  def program(code)
    Open3.capture3({ "HOOFBEAT_DSN" => @server.dsn }, RbConfig.ruby, "-r", LIBRARY, "-e", code)
  end

  def test_beat_reports_the_start_and_the_end_and_returns_the_value
    assert_equal 7, Hoofbeat.beat("nightly report/ü", schedule: "0 2 * * *", grace: 60) { 7 }
    start, finish = @server.pings
    assert_equal ["/p/key/nightly%20report%2F%C3%BC"] * 2, [start[0], finish[0]]
    assert_equal %w[run ok], @server.states
    assert_equal ["0 2 * * *", 60, "test"], start[1].values_at("schedule", "grace", "env")
    assert_match(/\A\h{8}-/, start[1]["run"])
    assert_equal start[1]["run"], finish[1]["run"]
  end

  def test_beat_sends_numbers_that_are_made_from_the_result
    count = ->(rows) { { rows: rows.size, share: 0.0 / 0 } }
    assert_equal [1, 2], Hoofbeat.beat("job", rules: "rows > 0", numbers: count) { [1, 2] }
    start, finish = @server.pings.map(&:last)
    assert_equal ["rows > 0", nil], start.values_at("rules", "numbers")
    assert_equal ["ok", nil, { "rows" => 2, "share" => "NaN" }], finish.values_at("state", "rules", "numbers")
    Hoofbeat.ping("job", numbers: { rows: 5 })
    assert_equal({ "rows" => 5 }, @server.pings.last.last["numbers"])
  end

  def test_a_job_whose_numbers_cannot_be_made_has_still_finished
    assert_output(nil, /can't make the numbers of a job: .*size/) do
      assert_nil(Hoofbeat.beat("job", numbers: ->(rows) { { rows: rows.size } }) { nil })
    end
    assert_equal %w[run ok], @server.states
  end

  def test_beat_reports_a_failure_and_raises_the_same_error
    error = nil
    raised = assert_raises(TypeError) do
      Hoofbeat.beat("job") do
        begin
          raise "root"
        rescue StandardError
          raise error = TypeError.new("no disk")
        end
      end
    end
    assert_same error, raised
    assert_equal %w[run fail], @server.states
    assert_equal "no disk", @server.pings.last[1]["message"]
    sent = @server.errors.fetch(0)
    assert_equal ["TypeError", "no disk", "job"],
                 sent.values_at("exception.type", "exception.message", "hoofbeat.job")
    assert_equal @server.pings[0][1]["run"], sent["hoofbeat.run"]
    refute_includes sent["exception.stacktrace"], "TypeError.new", "the source code is not sent"
    assert_match(/sdk_test.rb:\d+:in .*no disk \(TypeError\)\n.*root \(RuntimeError\)/m, sent["exception.stacktrace"])
  end

  def return_early
    Hoofbeat.beat("job") { return 1 }
  end

  def test_leaving_the_block_is_no_failure
    assert_equal 1, return_early
    assert_raises(SystemExit) { Hoofbeat.beat("job") { exit } }
    assert_equal %w[run ok run ok], @server.states
  end

  def test_a_job_that_was_stopped_has_failed_but_is_no_error
    assert_raises(SystemExit) { Hoofbeat.beat("job") { exit 3 } }
    assert_raises(Interrupt) { Hoofbeat.beat("job") { raise Interrupt } }
    assert_equal ["exit (exit code 3)", "Stopped by SIGINT"], @server.pings.filter_map { |_, body| body["message"] }
    assert_empty @server.errors
    assert_raises(Timeout::Error) { Timeout.timeout(0.3) { Hoofbeat.beat("job") { sleep } } }
    thread = Thread.new { Hoofbeat.beat("job") { sleep } }
    sleep 0.3
    thread.kill.join
    assert_equal %w[run fail] * 4, @server.states
    assert_empty @server.errors
  end

  BAD_ANSWERS = {
    "an error" => ->(socket) { socket.write "HTTP/1.1 500 Oops\r\ncontent-length: 0\r\n\r\n" },
    "nothing" => ->(_) {},
    "rubbish" => ->(socket) { socket.write "\xFF\x00 not HTTP\r\n\r\n" },
    "silence" => ->(_) { sleep 20 },
    "one byte at a time" => ->(socket) { loop { socket.write("H") && sleep(0.2) } },
    "a body one byte at a time" => lambda { |socket|
      socket.write "HTTP/1.1 202 Accepted\r\ncontent-length: 1000\r\n\r\n"
      loop { socket.write("a") && sleep(0.2) }
    }
  }.freeze

  BAD_ANSWERS.each do |name, answer|
    define_method("test_a_server_that_answers_#{name.tr(' ', '_')}_never_breaks_the_job") do
      @server.answer = answer
      start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      _, warning = capture_io { assert_equal 7, Hoofbeat.beat("job") { 7 } }
      assert_operator Process.clock_gettime(Process::CLOCK_MONOTONIC) - start, :<, 9
      assert_equal %w[run run run], @server.states, "it is tried twice, and the end waits behind it"
      assert_equal 1, warning.scan("Hoofbeat:").size, warning
    end
  end

  def test_what_failed_twice_is_sent_later_and_in_order
    working = @server.answer
    @server.answer = BAD_ANSWERS["an error"]
    capture_io do
      Hoofbeat.beat("job") { 7 }
      Hoofbeat.capture(StandardError.new("later"))
      Hoofbeat.flush
    end
    @server.requests.clear
    @server.answer = working
    sleep 2.7
    assert_equal %w[run ok], @server.states
    assert_operator @server.pings.last.last["duration"], :<, 1, "without its time in line"
    assert_equal 1, @server.errors.size
    sleep 2.5
    Hoofbeat.beat("job") { 7 }
    assert_equal %w[run ok run ok], @server.states, "each once, and directly again"
  end

  def test_an_answer_without_an_end_is_not_read_to_the_end
    @server.answer = lambda { |socket|
      socket.write "HTTP/1.1 202 Accepted\r\n\r\n"
      loop { socket.write("a" * 100_000) }
    }
    start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    Hoofbeat.ping("job")
    assert_operator Process.clock_gettime(Process::CLOCK_MONOTONIC) - start, :<, 1
  end

  def test_a_server_that_is_gone_never_breaks_the_job
    ["http://key@127.0.0.1:1/1", "http://key@no-such-host.invalid/1", "nonsense", "http://[", nil].each do |dsn|
      Hoofbeat.instance_variable_set(:@warned, false)
      _, warning = capture_io do
        Hoofbeat.init(dsn: dsn, uncaught: false)
        assert_equal 7, Hoofbeat.beat("job") { 7 }
        assert_raises(KeyError) { Hoofbeat.beat("job") { raise KeyError } }
      end
      assert_equal 1, warning.scan("Hoofbeat:").size, warning
    end
  end

  def test_a_redirect_is_not_followed_and_a_refusal_is_not_tried_again
    [301, 307, 404].each do |status|
      @server.requests.clear
      @server.answer = ->(socket) { socket.write "HTTP/1.1 #{status} No\r\nlocation: /moved\r\ncontent-length: 0\r\n\r\n" }
      Hoofbeat.instance_variable_set(:@warned, false)
      assert_output(nil, /#{status}/) { Hoofbeat.ping("job", state: "fail") }
      assert_equal [["/p/key/job", "fail"]], @server.requests.map { |path, body| [path, body["state"]] }
    end
  end

  def test_capture_does_not_wait_and_flush_does
    @server.answer = ->(_) { sleep 20 }
    start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    capture_io do
      5.times { Hoofbeat.capture(RuntimeError.new("x"), "order.id" => 7) }
      assert_operator Process.clock_gettime(Process::CLOCK_MONOTONIC) - start, :<, 1
      Hoofbeat.flush
    end
    assert_operator Process.clock_gettime(Process::CLOCK_MONOTONIC) - start, :<, 5.5
    assert_equal 10, @server.errors.size
    assert_equal "7", @server.errors[0]["order.id"]
  end

  def test_odd_values_never_raise
    odd = Class.new(StandardError) { def message = raise("no message") }
    own = Class.new(StandardError) { def message = { code: 1 } }
    [nil, BasicObject.new, "half \xFF", odd.new, own.new, RuntimeError.new("caf\xC3\xA9 \xFF".b)].each do |value|
      Hoofbeat.capture(value, "query" => BasicObject.new, "x" => "\xFF")
    end
    Hoofbeat.capture(RuntimeError.new, nil)
    Hoofbeat.flush
    assert_equal 7, @server.errors.size
    assert(@server.errors.any? { |sent| sent["exception.message"] == "café \uFFFD" })
    Hoofbeat.ping("\xFF")
    assert_output(nil, /Hoofbeat/) { Hoofbeat.ping("job", grace: Float::NAN) }
    error = odd.new
    assert_same error, assert_raises(odd) { Hoofbeat.beat("job") { raise error } }
  end

  def test_an_error_whose_message_is_not_implemented_is_raised_unchanged
    odd = Class.new(StandardError) { def message = raise(NotImplementedError) }
    error = odd.new
    assert_same error, assert_raises(odd) { Hoofbeat.beat("job") { raise error } }
    assert_equal ["[unprintable]"], @server.errors.map { |sent| sent["exception.message"] }
    Hoofbeat.capture("x", "a" => Class.new { def to_s = raise(NotImplementedError) }.new)
    Hoofbeat.flush
    assert_equal "[unprintable]", @server.errors.last["a"]
  end

  def test_a_timeout_around_a_job_is_one_error
    program('Timeout.timeout(0.3) { Hoofbeat.beat("job") { sleep } }')
    assert_equal %w[run fail], @server.states
    assert_equal ["Timeout::Error"], @server.errors.map { |sent| sent["exception.type"] }
  end

  def test_what_stops_the_waiting_does_not_lose_the_end
    # Both the start and the end are slow, so each is waited for.
    @server.answer = ->(socket) { sleep(0.6) && Receiver::GOOD.call(socket) }
    [0.2, 1].each do |seconds|
      _, problem, = program("Timeout.timeout(#{seconds}) { Hoofbeat.beat('job') { 1 } }")
      assert_match(/Timeout::Error/, problem)
    end
    program('Thread.new { sleep 0.2; Process.kill("TERM", $$) }; Hoofbeat.beat("job") { 1 }')
    assert_equal %w[run ok] * 3, @server.states
  end

  def test_a_job_that_finishes_as_the_program_ends_keeps_its_ok
    # The thread that sends is started after flush has looked, and is killed while it connects.
    program(<<~RUBY)
      Net::HTTP.prepend(Module.new { def start = [(sleep 0.3 if Thread.main.alive?), super].last })
      at_exit { $go = true; sleep 0.15 }
      Hoofbeat.init
      Thread.new { Hoofbeat.beat("job") { sleep 0.01 until $go } }
      sleep 0.5
    RUBY
    assert_equal %w[run ok], @server.states
  end

  def test_the_end_of_the_program_finds_an_address_that_answers
    # The start can't be sent, as only the line below knows this name.
    dsn = @server.dsn.sub("127.0.0.1", "hoofbeat.invalid")
    program(<<~RUBY)
      # As a DNS server would answer for a name with a dead address.
      def Addrinfo.getaddrinfo(_, port, *) = [Addrinfo.tcp("127.0.0.1", 1), Addrinfo.tcp("127.0.0.1", port)]
      Hoofbeat.init(dsn: #{dsn.dump})
      Thread.new { Hoofbeat.beat("job") { sleep } }
      sleep 0.5
    RUBY
    assert_equal %w[fail], @server.states
  end

  def test_an_environment_goes_with_all_of_a_run
    assert_raises(IOError) { Hoofbeat.beat("job", env: "staging") { raise IOError } }
    Hoofbeat.beat("job", env: nil) { 1 }
    assert_equal %w[staging staging test test], @server.pings.map { |_, body| body["env"] }
    _, logs = @server.requests.find { |path,| path == "/v1/logs" }
    assert_includes logs["resourceLogs"][0]["resource"].to_s, "staging"
  end

  def test_what_is_captured_at_the_very_end_is_sent
    program('at_exit { Hoofbeat.capture(RuntimeError.new("late")) }; Hoofbeat.init')
    assert_equal ["late"], @server.errors.map { |sent| sent["exception.message"] }
  end

  def test_a_job_that_the_end_of_the_program_kills_has_failed
    job = 'Thread.new { Hoofbeat.beat("job") { sleep } }; sleep 0.5'
    program(job)
    assert_equal %w[run fail], @server.states
    [BAD_ANSWERS["silence"], BAD_ANSWERS["an error"]].each do |answer|
      @server.answer = answer
      start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      program(job)
      assert_operator Process.clock_gettime(Process::CLOCK_MONOTONIC) - start, :<, 10
    end
  end

  def test_an_error_that_nothing_rescues_is_sent_once_and_ruby_ends_as_usual
    code = 'at_exit { puts "mine" }; Hoofbeat.%s; at_exit { puts "later" }; %s'
    out, problem, status = program(format(code, "init", 'raise RangeError, "lost"'))
    assert_equal ["later\nmine\n", 1], [out, status.exitstatus]
    assert_match(/lost \(RangeError\)/, problem)
    assert_equal ["true"], @server.errors.map { |sent| sent["hoofbeat.uncaught"] }

    program('Hoofbeat.beat("job") { raise RangeError, "lost" }')
    assert_equal 2, @server.errors.size, "beat has reported it too"

    program('Hoofbeat.init; Process.kill("TERM", $$); sleep')
    assert_equal 4, program("Hoofbeat.init; exit 4").last.exitstatus
    program("Hoofbeat.init(uncaught: false); raise 'mine'")
    assert_equal 2, @server.errors.size
  end

  def test_a_fork_sends_its_own
    _, problem, status = program(<<~RUBY)
      Hoofbeat.capture(RuntimeError.new("parent"))
      Hoofbeat.beat("job") do
        Process.wait(fork { Hoofbeat.beat("child") { 1 }; raise "in the child" })
        pid = fork or exit
        Process.wait(pid)
      end
    RUBY
    assert status.success?, problem
    assert_equal ["parent", "in the child"].sort, @server.errors.map { |sent| sent["exception.message"] }.sort
    states = @server.pings.group_by(&:first).transform_values { |sent| sent.map { |_, body| body["state"] } }
    assert_equal({ "/p/key/job" => %w[run ok], "/p/key/child" => %w[run ok] }, states)
  end
end
