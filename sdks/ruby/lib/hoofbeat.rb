# frozen_string_literal: true

require "erb"
require "json"
require "net/http"
require "securerandom"
require "timeout"
require "uri"

# Hoofbeat's SDK: beat watches a job, capture reports an error. It must never break the program it
# watches, so nothing here raises, and every try gives up after 2 seconds.
module Hoofbeat
  TIMEOUT = 2
  # Two tries for a request, twice when it follows another, and a little more.
  LIMIT = 9
  # More errors than this at once wait for each other.
  MAX_SENDING = 20
  # What failed twice is tried this often again, after a pause each time, and this many at once.
  LATE_TRIES = 15
  PAUSE = 2
  MAX_LATE = 100
  # By then it says nothing any more. A machine can sleep between two tries.
  MAX_WAIT = 90
  MAX_ANSWER = 10_000
  # What a method of a strange error or value may raise. Not what stops the program.
  FAILURES = [StandardError, ScriptError, SystemStackError].freeze
  private_constant :TIMEOUT, :LIMIT, :MAX_SENDING, :LATE_TRIES, :PAUSE, :MAX_LATE, :MAX_WAIT,
                   :MAX_ANSWER, :FAILURES

  # Errors that were reported, so one that nothing rescues after that is not reported again.
  @reported = ObjectSpace::WeakMap.new

  class << self
    # Optional. `dsn` is https://<key>@<host>/<project>, and defaults to HOOFBEAT_DSN.
    # `uncaught: false` doesn't report the error that ends the program.
    def init(dsn: nil, env: nil, release: nil, service: nil, uncaught: true)
      @uncaught = uncaught
      @target = parse(dsn || setting("HOOFBEAT_DSN"))
      unless @at_exit
        @at_exit = true
        at_exit { finish($!) }
      end
      @settings = {
        env: env || setting("HOOFBEAT_ENV") || setting("RAILS_ENV") || setting("RACK_ENV") || "production",
        release: release || setting("HOOFBEAT_RELEASE"),
        service: service || setting("HOOFBEAT_SERVICE")
      }
      nil
    end

    # Runs the block as the job: reports its start, its end, how long it took and any error.
    # Options: schedule, timezone, grace, limit, failures and rules. `numbers` is called with the
    # block's result, and returns the numbers of the run: ->(result) { { rows: result.size } }
    def beat(job, numbers: nil, **options)
      run = SecureRandom.uuid
      pid = Process.pid
      begin
        # Not waited for: the job starts at once.
        started = signal(job, **options, state: "run", run: run)
        result = yield
        found = count(numbers, result)
        result
      rescue Exception => error
        raise
      ensure
        # Also reached by `return` and `break` in the block, which are not failures, and by a child
        # that the job forked, which doesn't speak for the job.
        ended(job, run, error, options[:env], started, found) if Process.pid == pid
      end
    end

    # Sends one signal by hand, for a job that can't be wrapped in beat, and waits until it is sent.
    # `state` is run, ok, fail or log. Other options: run, message, count, numbers (a hash), and
    # the settings of beat.
    def ping(job, state: "ok", **options)
      wait(signal(job, **options, state: state))
    end

    # Reports an error, without waiting for it.
    def capture(error, attributes = {})
      busy = sending
      wait(busy.first) if busy.size >= MAX_SENDING
      sent = report(error, attributes)
      wait(sent) if @finished
      nil
    end

    # Waits until everything so far is sent. Call it before exit!, which skips what runs at exit.
    def flush
      give_up = now + LIMIT
      sending.each { |thread| wait(thread, [give_up - now, 0].max) }
      nil
    end

    private

    def setting(name)
      value = ENV[name].to_s.strip
      value unless value.empty?
    end

    def parse(dsn)
      return warn_once("HOOFBEAT_DSN is not set, so nothing is sent") unless dsn

      uri = URI.parse(dsn)
      return uri if uri.is_a?(URI::HTTP) && uri.host && uri.user

      raise URI::InvalidURIError
    rescue StandardError
      warn_once("HOOFBEAT_DSN is not a valid URL, so nothing is sent")
    end

    def warn_once(problem)
      return if @warned

      @warned = true
      Kernel.warn("Hoofbeat: #{text(problem, 500)} (shown once)")
    rescue StandardError
      nil # Nobody can read the warning.
    end

    # Ending the program or stopping the job is no bug in it. The last one is how Timeout.timeout
    # around a job stops it. Outside, that becomes a Timeout::Error, which can be reported.
    def bug?(error)
      !(error.nil? || error.is_a?(SystemExit) || error.is_a?(SignalException) ||
        error.class.name == "Timeout::ExitException")
    end

    # Everything is on its way before this waits, so nothing that stops the waiting can lose it.
    def ended(job, run, error, env, started, numbers)
      problem = case error
                # A thread that is killed also gets here, without an error.
                when nil then "The job's thread was stopped" if Thread.current.status == "aborting"
                when SystemExit then "#{text(error.message)} (exit code #{error.status})" unless error.success?
                when SignalException then "Stopped by SIG#{Signal.signame(error.signo)}"
                else message(error)
                end
      state = problem ? "fail" : "ok"
      sent = [signal(job, after: started, state: state, run: run, message: problem, env: env, numbers: numbers)]
      sent << report(error, { "hoofbeat.job" => job, "hoofbeat.run" => run }, env) if bug?(error)
      sent.each { |thread| wait(thread) }
    end

    # The job is done, so what goes wrong here must not make it fail.
    def count(numbers, result)
      numbers&.call(result)
    rescue *FAILURES => e
      warn_once("can't make the numbers of a job: #{message(e)}")
    end

    def finish(error)
      report(error, { "hoofbeat.uncaught" => true }) if @uncaught && bug?(error) && !@reported.key?(error)
      @finished = true # What other at_exit handlers still report has nobody else to wait for it.
      flush
    end

    def signal(job, after: nil, **options)
      init unless @settings
      body = { env: @settings[:env], **options.compact }.to_h do |name, value|
        # JSON has no NaN. As text, the server says that it isn't a number, and still counts the run.
        plain = value.transform_values { |v| v.is_a?(Numeric) && v.finite? ? v : text(v) } if name == :numbers && value.is_a?(Hash)
        [name, plain || (value.is_a?(Numeric) ? value : text(value))]
      end
      # A start that comes later could come after its end.
      post(body, after, can_wait: body[:state] != "run") { |key| "/p/#{key}/#{ERB::Util.url_encode(text(job))}" }
    end

    def report(error, attributes, env = nil)
      init unless @settings
      @reported[error] = true if Exception === error
      type, message, stack = describe(error)
      record = {
        timeUnixNano: Process.clock_gettime(Process::CLOCK_REALTIME, :nanosecond).to_s,
        severityNumber: 17, severityText: "ERROR", body: { stringValue: message },
        attributes: pairs(attributes.to_h.merge(
          "exception.type" => type, "exception.message" => message, "exception.stacktrace" => stack
        ))
      }
      resource = pairs("service.name" => @settings[:service], "service.version" => @settings[:release],
                       "deployment.environment.name" => env || @settings[:env])
      logs = [{ resource: { attributes: resource }, scopeLogs: [{ logRecords: [record] }] }]
      post({ resourceLogs: logs }) { "/v1/logs" }
    rescue *FAILURES => e
      warn_once(e.message)
    end

    def pairs(values)
      values.compact.map { |key, value| { key: text(key), value: { stringValue: text(value, 100_000) } } }
    end

    def describe(error)
      return ["Error", text(error), ""] unless Exception === error

      [error.class.name || "Error", message(error), text(trace(error), 100_000)]
    end

    # An error can have a message of its own that fails.
    def message(error)
      text(error.message)
    rescue *FAILURES
      "[unprintable]"
    end

    # As Ruby prints it, causes included. full_message would add a line of the source code.
    def trace(error, depth = 0)
      first, *rest = error.backtrace
      lines = ["#{first || $PROGRAM_NAME}: #{message(error)} (#{error.class})", *rest.map { |line| "\tfrom #{line}" }]
      lines << trace(error.cause, depth + 1) if error.cause && depth < 5
      lines.join("\n")
    end

    # Valid UTF-8, or it couldn't be sent. An error may hold a whole query or response, and the
    # server keeps this much of a message.
    def text(value, max = 10_000)
      string = String(value)
      string = string.dup.force_encoding(Encoding::UTF_8) if string.encoding == Encoding::BINARY
      string.encode(Encoding::UTF_8, invalid: :replace, undef: :replace).scrub[0, max]
    rescue *FAILURES
      "[unprintable]"
    end

    def now
      Process.clock_gettime(Process::CLOCK_MONOTONIC)
    end

    # The threads that are still sending. After a fork, the child has none.
    def sending
      Thread.list.select { |thread| thread[:hoofbeat] }
    end

    def wait(thread, limit = LIMIT)
      return unless thread

      thread.join(limit) || thread.kill
      nil
    ensure
      # Ruby ends the program by killing its threads, the one that sends too. It waits for what this
      # one still does, but allows no new threads.
      if thread && !Thread.main.alive?
        thread.join
        thread[:hoofbeat].call(true) unless thread[:sent]
      end
    end

    # Sends in a thread, once the thread `after` is done, so the end of a run never comes first.
    def post(body, after = nil, can_wait: true)
      target = @target or return
      json = JSON.generate(body)
      path = yield(target.user)
      # When it was made, and an ID.
      id = [Time.now, SecureRandom.uuid]
      work = lambda do |alone|
        after&.join
        deliver(target, path, json, id, alone)
      end
      thread = Thread.new do
        again = work.call(false)
        Thread.current[:sent] = true
        deliver_later(target, path, json, id) if again && can_wait
      end
      thread[:hoofbeat] = work
      thread
    rescue ThreadError # The program is ending, or has too many threads.
      work.call(true)
      nil
    rescue StandardError => e
      warn_once(e.message)
    end

    # Goes on in the background, as Hoofbeat may only be restarting. Nothing waits for it.
    def deliver_later(target, path, json, id)
      # Errors leave room for the ends of runs.
      most = path.start_with?("/p/") ? MAX_LATE : MAX_LATE / 2
      return if Thread.list.count { |thread| thread[:hoofbeat_late] } >= most

      thread = Thread.new do
        LATE_TRIES.times do
          sleep PAUSE
          break if Time.now > id.first + MAX_WAIT || !deliver(target, path, json, id, false, 1)
        end
      end
      thread[:hoofbeat_late] = true
    rescue ThreadError
      nil # The program is ending, or has too many threads.
    end

    # Returns whether it can help to try again later.
    def deliver(target, path, json, id, alone, most = 2)
      tries ||= 0
      # Timeout needs a thread of its own.
      limit = alone ? nil : TIMEOUT
      status, answer = Timeout.timeout(limit, nil, "no answer within #{TIMEOUT} seconds") do
        attempt(target, path, json, id, alone)
      end
      raise "the server answered #{status}" if status >= 500

      # A redirect is never followed: it can turn a POST into a GET, which would mean "ok".
      return false if status.between?(200, 299) && !answer.include?('"warnings"')

      warn_once("the server answered #{status} #{answer}".strip)
      false
    rescue Exception => e
      retry if (tries += 1) < most
      warn_once(e.message) if most > 1
      true
    end

    def attempt(target, path, json, id, alone)
      headers = { "content-type" => "application/json", "authorization" => "Bearer #{target.user}",
                  "accept-encoding" => "identity",
                  # An answer can get lost. This tells the server that the next try is the same report.
                  "idempotency-key" => id.last,
                  "hoofbeat-age" => (Time.now - id.first).to_s }
      http = Net::HTTP.new(target.hostname, target.port)
      http.use_ssl = target.scheme == "https"
      limit_steps(http) if alone
      http.start do
        http.request(Net::HTTP::Post.new(path, headers), json) do |response|
          answer = +""
          # Returning closes the connection, so an answer without an end is not read to the end.
          response.read_body { |part| return [response.code.to_i, answer] if (answer << part).size > MAX_ANSWER }
          return [response.code.to_i, answer]
        end
      end
    end

    # Without Timeout, each step gets the limit. Net::HTTP uses Timeout to connect, so an address that
    # answers is found before, and open_timeout is off. It would also limit the TLS handshake.
    # Socket.tcp would do, but since Ruby 3.4 it can start threads.
    def limit_steps(http)
      found = Addrinfo.getaddrinfo(http.proxy_address || http.address, http.proxy_port || http.port, nil, :STREAM)
      answering = found.find do |address|
        address.connect(timeout: TIMEOUT).close
        true
      rescue SystemCallError
        false
      end
      raise "can't connect" unless answering

      http.ipaddr = answering.ip_address unless http.proxy?
      http.open_timeout = nil
      http.read_timeout = http.write_timeout = TIMEOUT
      http.define_singleton_method(:ssl_socket_connect) { |socket, _| super(socket, TIMEOUT) }
    end
  end
end
