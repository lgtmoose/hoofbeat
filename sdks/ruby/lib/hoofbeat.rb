# frozen_string_literal: true

require "erb"
require "json"
require "net/http"
require "securerandom"
require "timeout"
require "uri"

# Hoofbeat's SDK: beat watches a job, capture reports an error. It must never break the program it
# watches, so nothing here raises, and every request gives up after 2 seconds.
module Hoofbeat
  TIMEOUT = 2
  # Two tries, and a little more for a thread that is slow to start.
  LIMIT = 4.5
  # More errors than this at once wait for each other.
  MAX_SENDING = 20
  MAX_ANSWER = 10_000
  private_constant :TIMEOUT, :LIMIT, :MAX_SENDING, :MAX_ANSWER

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
    # Options: schedule, timezone, grace, limit and failures.
    def beat(job, **options)
      run = SecureRandom.uuid
      pid = Process.pid
      # Not waited for: the job starts at once. The end waits for it, so the two arrive in order.
      started = signal(job, **options, state: "run", run: run)
      begin
        yield
      rescue Exception => error
        raise
      ensure
        # Also reached by `return` and `break` in the block, which are not failures, and by a child
        # that the job forked, which doesn't speak for the job.
        if Process.pid == pid
          wait(started)
          ended(job, run, error)
        end
      end
    end

    # Sends one signal by hand, for a job that can't be wrapped in beat, and waits until it is sent.
    # `state` is run, ok, fail or log. Other options: run, message, count, and those of beat.
    def ping(job, state: "ok", **options)
      wait(signal(job, **options, state: state))
    end

    # Reports an error, without waiting for it.
    def capture(error, attributes = {})
      report(error, attributes)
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

    # Ending the program or stopping the job is no bug in it.
    def bug?(error)
      !(error.nil? || error.is_a?(SystemExit) || error.is_a?(SignalException))
    end

    def ended(job, run, error)
      problem = case error
                # A thread that is killed also gets here, without an error.
                when nil then "The job's thread was stopped" if Thread.current.status == "aborting"
                when SystemExit then "#{text(error.message)} (exit code #{error.status})" unless error.success?
                when SignalException then "Stopped by SIG#{Signal.signame(error.signo)}"
                else message(error)
                end
      sent = [signal(job, state: problem ? "fail" : "ok", run: run, message: problem)]
      sent << report(error, { "hoofbeat.job" => job, "hoofbeat.run" => run }) if bug?(error)
      sent.each { |thread| wait(thread) }
    end

    def finish(error)
      report(error, { "hoofbeat.uncaught" => true }) if @uncaught && bug?(error) && !@reported.key?(error)
      flush
    end

    def signal(job, **options)
      init unless @settings
      body = { env: @settings[:env], **options }.compact.transform_values { |v| v.is_a?(Numeric) ? v : text(v) }
      post(body) { |key| "/p/#{key}/#{ERB::Util.url_encode(text(job))}" }
    end

    def report(error, attributes)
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
                       "deployment.environment.name" => @settings[:env])
      logs = [{ resource: { attributes: resource }, scopeLogs: [{ logRecords: [record] }] }]
      post({ resourceLogs: logs }) { "/v1/logs" }
    rescue StandardError => e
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
    rescue StandardError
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
    rescue StandardError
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
      thread.join(limit) || thread.kill if thread
      nil
    end

    def post(body)
      target = @target or return
      json = JSON.generate(body)
      path = yield(target.user)
      busy = sending
      wait(busy.first) if busy.size >= MAX_SENDING
      thread = Thread.new { deliver(target, path, json) }
      thread[:hoofbeat] = true
      thread
    rescue StandardError => e
      warn_once(e.message)
    end

    def deliver(target, path, json)
      tries ||= 0
      status, answer = Timeout.timeout(TIMEOUT, nil, "no answer within #{TIMEOUT} seconds") { attempt(target, path, json) }
      raise "the server answered #{status}" if status >= 500

      # A redirect is never followed: it can turn a POST into a GET, which would mean "ok".
      return if status.between?(200, 299) && !answer.include?('"warnings"')

      warn_once("the server answered #{status} #{answer}".strip)
    rescue Exception => e
      retry if (tries += 1) < 2
      warn_once(e.message)
    end

    def attempt(target, path, json)
      headers = { "content-type" => "application/json", "authorization" => "Bearer #{target.user}",
                  "accept-encoding" => "identity" }
      Net::HTTP.start(target.hostname, target.port, use_ssl: target.scheme == "https") do |http|
        http.request(Net::HTTP::Post.new(path, headers), json) do |response|
          answer = +""
          # Returning closes the connection, so an answer without an end is not read to the end.
          response.read_body { |part| return [response.code.to_i, answer] if (answer << part).size > MAX_ANSWER }
          return [response.code.to_i, answer]
        end
      end
    end
  end
end
