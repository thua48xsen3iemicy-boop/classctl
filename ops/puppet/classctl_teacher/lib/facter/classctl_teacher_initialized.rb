# frozen_string_literal: true

Facter.add(:classctl_teacher_initialized) do
  setcode do
    service = if File.directory?('/run/systemd/system')
                '/etc/systemd/system/classctl-server.service'
              else
                '/etc/init.d/classctl-server'
              end
    [
      service,
      '/etc/classctl/server/ca.pem',
      '/etc/classctl/server/cert.pem',
      '/etc/classctl/server/key.pem',
      '/etc/classctl/policy.json',
      '/var/lib/classctl/coordinator/room.sqlite',
    ].all? { |path| File.file?(path) }
  end
end
