# frozen_string_literal: true

Gem::Specification.new do |spec|
  spec.name = "hoofbeat"
  spec.version = "0.0.0"
  spec.summary = "Monitor jobs and errors with Hoofbeat. No dependencies."
  spec.homepage = "https://github.com/lgtmoose/hoofbeat"
  spec.authors = ["Hoofbeat contributors"]
  spec.license = "Apache-2.0"
  # The oldest version that Ruby's maintainers still support. Before it, a job that is stopped by
  # Timeout.timeout looks like one that finished.
  spec.required_ruby_version = ">= 3.3"
  spec.files = ["lib/hoofbeat.rb", "README.md", "LICENSE"]
  spec.metadata = {
    "source_code_uri" => "https://github.com/lgtmoose/hoofbeat/tree/main/sdks/ruby",
    "rubygems_mfa_required" => "true"
  }
end
