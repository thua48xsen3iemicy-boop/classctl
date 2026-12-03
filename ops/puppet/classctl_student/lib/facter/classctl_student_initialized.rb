# frozen_string_literal: true

Facter.add(:classctl_student_initialized) do
  setcode do
    release = '/opt/classctl/current-session'
    File.symlink?(release) && [
      "#{release}/.ready",
      '/opt/classctl/bin/node-start',
      '/opt/classctl/bin/session-start',
      '/etc/xdg/autostart/classctl.desktop',
      '/etc/classctl/node/ca.pem',
      '/etc/classctl/node/cert.pem',
      '/etc/classctl/node/key.pem',
    ].all? { |path| File.file?(path) }
  end
end
