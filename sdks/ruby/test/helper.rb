# frozen_string_literal: true

require "json"
require "minitest/autorun"
require "open3"
require "socket"
require_relative "../lib/hoofbeat"

LIBRARY = File.expand_path("../lib/hoofbeat.rb", __dir__)

# A real HTTP server that can misbehave. `answer` gets the socket after each request.
class Receiver
  GOOD = ->(socket) { socket.write "HTTP/1.1 202 Accepted\r\ncontent-length: 2\r\n\r\n{}" }
  attr_accessor :answer
  attr_reader :requests

  def initialize
    @requests = []
    @answer = GOOD
    @server = TCPServer.new("127.0.0.1", 0)
    Thread.new { loop { Thread.new(@server.accept) { |socket| serve(socket) } } }
  end

  def dsn = "http://key@127.0.0.1:#{@server.addr[1]}/1"
  def pings = requests.select { |path,| path.start_with?("/p/") }
  def states = pings.map { |_, body| body["state"] }

  def errors
    requests.select { |path,| path == "/v1/logs" }.map do |_, body|
      body.dig("resourceLogs", 0, "scopeLogs", 0, "logRecords", 0, "attributes")
          .to_h { |a| [a["key"], a["value"]["stringValue"]] }
    end
  end

  private

  def serve(socket)
    path = (socket.gets or return).split[1]
    length = 0
    while (line = socket.gets.chomp) != ""
      length = line[/\d+/].to_i if line.downcase.start_with?("content-length")
    end
    body = JSON.parse(socket.read(length))
    # The start arrives slowly, so an end that didn't wait for it would come first.
    sleep 0.1 if body["state"] == "run"
    @requests << [path, body]
    @answer.call(socket)
  rescue SystemCallError, IOError
    nil # The client gave up.
  ensure
    socket.close
  end
end
